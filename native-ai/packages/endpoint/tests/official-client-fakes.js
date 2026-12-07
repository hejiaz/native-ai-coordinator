// Offline stand-ins for the official clients. Each is a real executable that answers the commands this app runs the
// way the client does, and enforces what the client enforces: Claude Code's permission modes per model, reported in its
// init event when it prints every event, and the tools it is told to deny, Codex's sandbox and its app-server JSON-RPC. A fresh turn starts a session of
// its own and a resumed one reports the session it resumed. Behaviour is read from a file beside the executable at each
// run, so a test can change it between runs; every run's argv is appended to a log beside it, and each app-server start
// counted.
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const SCRIPT = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const self = process.argv[1];
const kind = path.basename(self).replace(/^fake-/, '');
const argv = process.argv.slice(2);
const behaviour = JSON.parse(fs.readFileSync(self + '.json', 'utf8'));
fs.appendFileSync(self + '.log', JSON.stringify(argv) + '\n');
const turn = behaviour.turn ?? {};
const flag = (name) => { const at = argv.indexOf(name); return at >= 0 ? argv[at + 1] : undefined; };
const counted = (suffix) => {
  const file = self + suffix;
  const count = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0;
  fs.writeFileSync(file, String(count + 1));
  return count;
};
const starts = () => counted('.starts');
// The schema a turn's reply is held to: Claude Code takes it as an argument, Codex as a file it reads before the turn
// starts and fails without. Each one given is logged beside the executable.
const schemaText = kind === 'claude' ? flag('--json-schema')
  : flag('--output-schema') === undefined ? undefined : fs.readFileSync(flag('--output-schema'), 'utf8');
const schema = schemaText === undefined ? undefined : JSON.parse(schemaText);
if (schema !== undefined) fs.appendFileSync(self + '.schemas', JSON.stringify(schema) + '\n');
/** The session a turn runs in: the one it resumes, or a new one, numbered from 1. */
const sessionOf = (resumed, prefix) => resumed ?? prefix + (counted('.sessions') + 1);
const login = (start = 0) => {
  const account = behaviour.account ?? null;
  return Array.isArray(account) ? account[Math.min(start, account.length - 1)] ?? null : account;
};
const out = (text) => {
  if (!turn.splitUtf8) return process.stdout.write(text);
  const bytes = Buffer.from(text);
  for (let at = 0; at < bytes.length; at += 4097) process.stdout.write(bytes.subarray(at, at + 4097));
};
const end = (text, code = 0) => {
  if (turn.ignoreTerm) process.on('SIGTERM', () => {});
  if (turn.grandchild) {
    const child = spawn('sleep', ['30'], { stdio: ['ignore', 'inherit', 'inherit'] });
    fs.writeFileSync(self + '.grandchild', String(child.pid));
  }
  out(text);
  if (turn.hang) setInterval(() => {}, 1000); else process.exitCode = code;
};
// The tools --disallowedTools names, comma or space separated in the arguments up to the next option.
const deniedAt = argv.indexOf('--disallowedTools');
const deniedTools = [];
for (const arg of deniedAt < 0 ? [] : argv.slice(deniedAt + 1)) {
  if (arg.startsWith('-')) break;
  deniedTools.push(...arg.split(/[\s,]+/).filter(Boolean));
}
// A denied tool is refused in every mode, whatever the allow rules say. The client takes a tool denied by its bare name
// out of what its model is offered; a turn scripted to write calls it anyway here, and the call is refused and listed
// among the result's denials, as a call a deny rule refuses is. Plan mode allows no edit. In any other mode an allow
// rule applies; past it, acceptEdits lets a write run without asking, and auto mode lets one run inside the working
// directory where the client approves those edits without its classifier (autoEditsInWorkingDirectory, as Claude
// Code's permission-modes page describes auto mode). Otherwise auto mode in print mode refuses the write, as Claude
// Code 2.1.274 did.
const writeAllowed = (file, mode) => !deniedTools.includes('Write') && mode !== 'plan' && (mode === 'acceptEdits' ||
  (mode === 'auto' && behaviour.autoEditsInWorkingDirectory === true && !path.isAbsolute(file) &&
    !path.normalize(file).startsWith('..')) ||
  (argv.includes('Edit(./.native-ai/tasks/**)') && file.startsWith('.native-ai/tasks/')));
const writeTurnFile = () => {
  fs.mkdirSync(path.dirname(turn.write), { recursive: true });
  fs.writeFileSync(turn.write, turn.reply ?? 'done');
};

if (argv[0] === '--version') { end(kind + ' 1.0.0\n'); return; }

if (kind === 'claude') {
  if (argv[0] === '--help') {
    end('  --permission-mode <mode>  Permission mode (choices: "acceptEdits", "auto", "default", "plan")\n');
    return;
  }
  if (argv[0] === 'auth') {
    const email = login();
    const method = behaviour.authMethod ?? 'claude.ai';
    end(JSON.stringify(email ? { loggedIn: true, authMethod: method, email } : { loggedIn: false }));
    return;
  }
  if (turn.authExpired) {
    process.stderr.write('OAuth session expired. Please run /login.\n');
    process.exitCode = 1;
    return;
  }
  const model = flag('--model') ?? behaviour.defaultModel ?? 'claude-sonnet-5';
  const requested = flag('--permission-mode') ?? 'default';
  // Haiku drops headless auto mode to "default" without a word.
  const mode = requested === 'auto' && /haiku/i.test(model) ? 'default' : requested;
  const allowed = !turn.write || writeAllowed(turn.write, mode);
  const denials = allowed ? []
    : [{ tool_name: 'Write', tool_use_id: 'toolu_1', tool_input: { file_path: turn.write } }];
  const refused = 'I could not write the file: permission was denied.';
  const session = sessionOf(flag('--resume'), 'claude-session-');
  const text = turn.fail ?? (denials.length ? refused : turn.reply ?? 'done');
  const result = {
    type: 'result', subtype: 'success', is_error: Boolean(turn.fail), terminal_reason: 'completed', result: text,
    session_id: session, permission_denials: denials,
    // Held to a schema, the result event carries the reply as structured_output, beside its text.
    ...(schema !== undefined && !turn.fail ? { structured_output: JSON.parse(turn.reply) } : {}),
  };
  // Asked for every event, it prints its init event first, naming the mode and model it ran in, then its reply and the
  // result event; asked for json, the result event alone. A turn that writes works a while before it writes and
  // replies.
  const stream = flag('--output-format') === 'stream-json';
  const init = { type: 'system', subtype: 'init', session_id: session, model, permissionMode: mode };
  if (stream) out(JSON.stringify(init) + '\n');
  const assistant = { type: 'assistant', session_id: session, message: { model, content: [{ type: 'text', text }] } };
  const finish = () => {
    if (turn.write && allowed) writeTurnFile();
    const events = stream ? [assistant, result] : [result];
    end(events.map((event) => JSON.stringify(event)).join('\n') + '\n', turn.fail ? 1 : 0);
  };
  if (turn.write) setTimeout(finish, turn.firstOutputMs ?? 300); else finish();
  return;
}

// Codex
if (argv[0] === 'app-server') {
  const email = login(starts());
  const reply = (message) => process.stdout.write(JSON.stringify(message) + '\n');
  let buffered = '';
  process.stdin.on('data', (chunk) => {
    buffered += chunk;
    for (let at; (at = buffered.indexOf('\n')) >= 0;) {
      const message = JSON.parse(buffered.slice(0, at));
      buffered = buffered.slice(at + 1);
      if (message.id === undefined) continue;
      if (message.method === 'initialize') reply({ id: message.id, result: { userAgent: 'codex-fake' } });
      else if (message.method === 'account/read') {
        reply({ id: message.id, result: {
          account: email ? { type: 'chatgpt', email, planType: 'plus' } : null, requiresOpenaiAuth: true,
        } });
      } else if (message.method === 'model/list') {
        reply({ id: message.id, result: { nextCursor: null, data: (behaviour.models ?? []).map((offer) => ({
          model: offer.model, hidden: offer.hidden ?? false,
          supportedReasoningEfforts: (offer.efforts ?? []).map((effort) => ({ reasoningEffort: effort })),
        })) } });
      } else if (message.method === 'account/rateLimits/read') {
        reply({ id: message.id, result: {
          rateLimits: { limitId: 'codex', planType: 'plus', primary: { usedPercent: 18 }, secondary: null },
        } });
      } else reply({ id: message.id, error: { code: -32601, message: 'unknown method' } });
    }
  });
  process.stdin.on('end', () => process.exit(0));
  return;
}
if (turn.authExpired) { process.stderr.write('Error: OAuth session expired\n'); process.exitCode = 1; return; }
// exec runs read-only unless its sandbox is set, by -s on a fresh turn or sandbox_mode on a resumed one.
const sandbox = flag('-s') ?? argv.find((arg) => arg.startsWith('sandbox_mode='))?.slice('sandbox_mode='.length) ??
  'read-only';
if (turn.write && sandbox !== 'read-only') writeTurnFile();
const thread = sessionOf(argv[1] === 'resume' ? argv[2] : undefined, 'codex-thread-');
const events = [{ type: 'thread.started', thread_id: thread }];
if (turn.fail) {
  const error = { type: 'invalid_request_error', message: turn.fail };
  const message = JSON.stringify({ type: 'error', status: 400, error });
  events.push({ type: 'error', message }, { type: 'turn.failed', error: { message } });
} else {
  events.push({ type: 'item.completed', item: { type: 'agent_message', text: turn.reply ?? 'done' } });
  events.push({ type: 'turn.completed' });
}
end(events.map((event) => JSON.stringify(event)).join('\n') + '\n', turn.fail ? 1 : 0);
`;

/** Writes a fake client named after `kind` into `dir`, behaving as `behaviour` says; returns its path. */
export async function installFakeClient(dir, kind, behaviour) {
  const executable = join(dir, `fake-${kind}`);
  await writeFile(executable, `#!${process.execPath}\n(() => {${SCRIPT}})();\n`, { mode: 0o700 });
  await chmod(executable, 0o700);
  await setFakeBehaviour(executable, behaviour);
  return executable;
}

export async function setFakeBehaviour(executable, behaviour) {
  await writeFile(`${executable}.json`, JSON.stringify(behaviour));
}

/** The schema each turn's reply was held to, in order. */
export async function fakeSchemas(executable) {
  const log = await readFile(`${executable}.schemas`, 'utf8').catch(() => '');
  return log.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

/** The argv of every run of the fake so far, in order. */
export async function fakeRuns(executable) {
  const log = await readFile(`${executable}.log`, 'utf8').catch(() => '');
  return log.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}
