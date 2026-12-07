import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agyConfig, classifyAgyAccount } from '../src/providers/official-client/antigravity.ts';
import { cliBillingRefusal, cliAccountAnswer } from '../src/providers/official-client/cli-configs.ts';
import { PROVIDER_MANIFEST } from '../src/providers/manifest.ts';
import { mkdtemp, writeFile, chmod, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCliAccount } from '../src/providers/official-client/cli-configs.ts';
import { CliAgentAdapter, runCli } from '../src/providers/official-client/cli-agent.ts';
import { createWorkerTurnRequest, PENDING_NATIVE_LOCATOR } from '@native-ai/shared';

const native = (...events: object[]) => events.map((event) => JSON.stringify(event)).join('\n');
const init = { event: 'init', init: { permission_mode: 'request-review' } };
const result = { event: 'result', result: {
  conversation_id: 'native-agy-session', status: 'SUCCESS', response: 'native reply', num_turns: 1,
} };
const config = agyConfig('agy');

test('Antigravity routes through the existing official-client factory and keeps its terms disclosure', () => {
  const google = PROVIDER_MANIFEST.google!;
  assert.equal(google.codingBinDefault, 'agy');
  assert.equal(google.surfaces.coding_agent!.family, 'official_client');
  assert.equal(google.surfaces.coding_agent!.planner, true);
  assert.equal(google.surfaces.coding_agent!.cliConfig!('agy', {}).providerName, 'google');
  assert.equal(google.surfaces.coding_agent!.termsStance.label, 'incompatible');
});

test('Antigravity planner uses native plan mode and exact resume with structured decisions', () => {
  for (const argv of [config.makeCreateArgv('plan', 'router', undefined, ['--json-schema', '{}']),
    config.makeResumeArgv('exact-plan', 'next', 'router', undefined, ['--json-schema', '{}'])]) {
    assert.equal(argv[argv.indexOf('--mode') + 1], 'plan');
    assert.equal(argv[argv.indexOf('--json-schema') + 1], '{}');
    assert.ok(!argv.includes('--dangerously-skip-permissions'));
    assert.ok(!argv.includes('--continue'));
  }
  const decision = { kind: 'finish', answer: 'Final report is ready.' };
  assert.deepEqual(JSON.parse(config.parseReply!(native({ ...result,
    result: { ...result.result, structured_output: decision } }))!), decision);
});

test('create and exact resume retain native permissions, login and subscription billing', () => {
  const cfg = agyConfig('/native/agy', { model: 'native-model', effort: 'high' });
  for (const argv of [cfg.makeCreateArgv('task', 'worker', '/work'),
    cfg.makeResumeArgv('exact-session', 'next', 'worker', '/work')]) {
    assert.equal(argv[argv.indexOf('--mode') + 1], 'auto');
    assert.equal(argv[argv.indexOf('--output-format') + 1], 'stream-json');
    assert.equal(argv[argv.indexOf('--model') + 1], 'native-model');
    assert.equal(argv[argv.indexOf('--effort') + 1], 'high');
    assert.deepEqual(JSON.parse(argv[argv.indexOf('--settings') + 1]!), { useG1Credits: false });
    assert.ok(!argv.includes('--dangerously-skip-permissions'));
    assert.ok(!argv.includes('--continue'));
  }
  const resume = cfg.makeResumeArgv('exact-session', 'next', 'worker');
  assert.equal(resume[resume.indexOf('--conversation') + 1], 'exact-session');
  assert.equal(cfg.env?.HOME, undefined);
});

test('only native final success with an exact session is completed; partial and failed output stay failures', () => {
  assert.equal(config.parseSessionId(native(init, result)), 'native-agy-session');
  assert.equal(config.parseReply!(native(init, result)), 'native reply');
  assert.equal(config.parseReply!(native(init, { event: 'result', result: { ...result.result, response: '' } })), '',
    'an empty final response is the reply');
  assert.equal(config.parseTerminal(native(init, result), 0), 'completed');
  assert.equal(config.parseTerminal(native(init), 0), 'unknown');
  assert.equal(config.parseTerminal(native(result), 1), 'failed');
  for (const status of ['ERROR', 'CANCELED', 'INTERRUPTED', 'WAITING', 'RUNNING']) {
    assert.notEqual(config.parseTerminal(native({ event: 'result', result: { ...result.result, status } }), 0),
      'completed');
  }
  assert.notEqual(config.parseTerminal(native({ event: 'result', result: {
    ...result.result, conversation_id: '',
  } }), 0), 'completed');
});

test('native permission bypass or actions before init stop the turn', () => {
  assert.equal(config.watchTurn!()(init), null);
  assert.ok(config.watchTurn!()({ event: 'step_update', step_update: { state: 'ACTIVE' } }));
  assert.ok(config.watchTurn!()({ event: 'init', init: { permission_mode: 'always-proceed' } }));
  const gate = config.watchTurn!();
  assert.equal(gate(init), null);
  assert.ok(gate({ event: 'init', init: { permission_mode: 'always-proceed' } }));
});

test('a native fallback retains its permissions without claiming the requested auto mode actually ran', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-effective-mode-'));
  try {
    const target = { targetId: 'agy', surfaceId: 'agy', key: { providerId: 'google', accountBindingId: 'native',
      nativeModeId: 'coding_agent', modelId: 'provider_default', effortId: 'provider_default' } };
    const adapter = new CliAgentAdapter(agyConfig(process.execPath), target, 'google-coding', dir, dir,
      async (_bin, args, _cwd, _env, options = {}) => {
        if (args.includes('--help')) return { code: 0, stdout: '--mode (auto, plan)', stderr: '' };
        options.onStdout?.(native(init, result));
        return { code: 0, stdout: native(init, result),
          stderr: 'warning: --mode auto is not available for this account; continuing in the default mode.\n' };
      });
    const request = createWorkerTurnRequest({ agentFolder: '.', attemptId: 'native-mode', taskId: 'task',
      assignmentId: 'step', objective: 'Reply only.', taskFolder: '.native-ai/tasks/2026-11-23-aaaaaaaa',
      instructionRevision: 1, instructions: [], inputArtifactIds: [], inputArtifactRevisions: {} });
    const handle = await adapter.submit(PENDING_NATIVE_LOCATOR, { attemptId: request.attemptId, request,
      state: { delivery: 'prepared', turn: 'not_started', artifact: 'pending' }, attemptStartedAtMs: Date.now() });
    const turn = { ...handle, request };
    let snapshot;
    for (let i = 0; i < 100; i++) {
      snapshot = await adapter.observe(PENDING_NATIVE_LOCATOR, turn);
      if (snapshot.state.turn === 'completed') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(snapshot!.state.turn, 'completed');
    assert.equal(handle.permissionMode, undefined, 'the launch flag is not evidence of the effective mode');
    assert.equal(snapshot!.permissionMode, undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('account observation uses fresh native identity and paid tier, never quotas or a supplied account label', () => {
  const account = { product: 'antigravity', email: 'owner@example.test', plan_tier: 'Google AI Pro' };
  assert.equal(classifyAgyAccount(account).billing, 'subscription_verified');
  assert.equal(classifyAgyAccount(account).nativeAccountId, 'owner@example.test');
  assert.notEqual(cliAccountAnswer(classifyAgyAccount(account), 'other@example.test').state, 'signed_in');
  for (const value of [{}, { ...account, email: '' }, { ...account, plan_tier: undefined },
    { ...account, plan_tier: 'Free' }, { ...account, product: 'other' }, { quota: { remaining_fraction: 1 } }]) {
    assert.notEqual(classifyAgyAccount(value).billing, 'subscription_verified');
  }
});

test('alternate API and ADC billing selectors block before native dispatch', () => {
  for (const name of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AGY_ADC_AUTH', 'GOOGLE_APPLICATION_CREDENTIALS',
    'GOOGLE_GENAI_USE_VERTEXAI', 'CLOUDSDK_AUTH_ACCESS_TOKEN']) {
    assert.match(cliBillingRefusal(config, { [name]: 'present' })!.reason, new RegExp(name));
  }
});

test('native configuration selecting Cloud, custom models, API billing or credits refuses before opening a terminal',
  async () => {
    for (const changed of [{ gcp: { project: 'cloud-project' } }, { customModelsConfig: {} },
      { modelProvider: 'gemini' }, { useG1Credits: true }]) {
      let calls = 0;
      const account = await readCliAccount(config, process.cwd(), async (_bin, args) => {
        calls++;
        assert.ok(args.includes('/config'));
        return { code: 0, stderr: '', stdout: JSON.stringify({ num_turns: 0, command: { name: 'config',
          data: { config: { gcp: null, customModelsConfig: null, modelProvider: '', useG1Credits: false,
            ...changed } } } }) };
      });
      assert.equal(account.status, 'unknown');
      assert.equal(calls, process.platform === 'darwin' ? 1 : 0,
        'unverified platforms refuse before starting the client');
    }
  });

// What the client's status line reports is its own: the probe copies it whole and reads it however long it is.
test('the account probe keeps the status-line report whole, however long, and reads the account from it', async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  let command = '';
  const account = await readCliAccount(config, process.cwd(), async (_bin, args) => {
    if (args.includes('/config')) return { code: 0, stderr: '', stdout: JSON.stringify({ num_turns: 0,
      command: { name: 'config', data: { config: { gcp: null, customModelsConfig: null, modelProvider: '',
        useG1Credits: false } } } }) };
    if (args.includes('--help')) return { code: 0, stderr: '--settings', stdout: '' };
    // The terminal run: its status line writes the client's report to the probe's private folder.
    command = JSON.parse(args[args.indexOf('--settings') + 1]!).statusLine.command;
    const dir = args[args.indexOf('agy-account') + 1]!;
    // The terminal's group, which the probe ends afterwards: none is left running here.
    await writeFile(join(dir, 'owner'), 'exited\n');
    await writeFile(join(dir, 'identity.json'), JSON.stringify({ product: 'antigravity', email: 'owner@example.test',
      plan_tier: 'Google AI Pro', agent_state: 'idle', notes: 'x'.repeat(512 * 1024) }), { mode: 0o600 });
    return { code: 0, stderr: '', stdout: '' };
  });
  assert.deepEqual(account, { status: 'available', billing: 'subscription_verified',
    nativeAccountId: 'owner@example.test' });
  assert.doesNotMatch(command, /head -c/, 'the status line copies its report whole');
});

test('permission decisions come from native tool evidence, never words in the delivered reply', async () => {
  for (const response of ['permission denied', 'requires approval', 'Example: denied_actions: []']) {
    assert.equal(config.parsePermissionDenials!(native(init, { ...result, result: { ...result.result, response } })),
      null, response);
  }
  const denied = await readFile(new URL('./fixtures/antigravity-denied.jsonl', import.meta.url), 'utf8');
  assert.match(config.parsePermissionDenials!(denied)!, /write_file/);
});

test('an early terminal startup timeout leaves no late client after probe cleanup', {
  skip: process.platform !== 'darwin',
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-late-start-'));
  const marker = join(dir, 'started');
  const bin = join(dir, 'fake-agy');
  await writeFile(bin, `#!/bin/sh\ntouch '${marker}'\nexit 33\n`, { mode: 0o700 });
  try {
    let late: Parameters<typeof runCli> | undefined;
    const observation = await readCliAccount(agyConfig(bin), process.cwd(), async (bin, args, cwd, env, options) => {
      if (args.includes('/config')) return { code: 0, stderr: '', stdout: JSON.stringify({ num_turns: 0,
        command: { name: 'config', data: { config: { gcp: null, customModelsConfig: null,
          modelProvider: '', useG1Credits: false } } } }) };
      if (args.includes('--help')) return { code: 0, stderr: '--settings', stdout: '' };
      late = [bin, args, cwd, env, { ...options, timeoutMs: 2_000 }];
      return { code: 124, timedOut: true, stderr: '', stdout: '' };
    });
    assert.equal(observation.status, 'unknown');
    assert.ok(late);
    const run = await runCli(...late);
    assert.equal(run.timedOut, false, 'the exec wrapper exits when its owned directory no longer exists');
    assert.equal(run.code, 1, 'the wrapper refuses startup after cleanup');
    await assert.rejects(readFile(marker), { code: 'ENOENT' }, 'the late client was never launched');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('the prompt-free native account hook works through the real process runner and terminal wrapper', {
  skip: process.platform !== 'darwin',
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-account-replay-'));
  try {
    const bin = join(dir, 'agy');
    await writeFile(bin, `#!${process.execPath}\n` + String.raw`
const {execSync}=require('node:child_process');
const a=process.argv.slice(2);
if(a.includes('/config')) console.log(JSON.stringify({num_turns:0,command:{name:'config',data:{config:{
  gcp:null,customModelsConfig:null,modelProvider:'',useG1Credits:false}}}}));
else if(a.includes('--help')) console.error('--settings session-only settings\n--mode (auto, plan)');
else {
  const settings=JSON.parse(a[a.indexOf('--settings')+1]);
  execSync(settings.statusLine.command,{input:JSON.stringify({product:'antigravity',email:'owner@example.test',
    plan_tier:'Google AI Pro',agent_state:'idle'})});
  setInterval(()=>{},1000);
}
`);
    await chmod(bin, 0o700);
    // A packaged Electron executable has its RunAsNode fuse disabled. The hook must work without a Node CLI there.
    const executable = process.execPath;
    let account;
    try {
      process.execPath = '/nonexistent/Native AI Coordinator';
      account = await readCliAccount(agyConfig(bin), dir, runCli);
    } finally { process.execPath = executable; }
    assert.deepEqual(account, { status: 'available', billing: 'subscription_verified',
      nativeAccountId: 'owner@example.test' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
