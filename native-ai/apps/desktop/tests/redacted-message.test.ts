import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { privateRoots, redactedMessage } from '../main/security/redacted-message.ts';

/** A macOS home folder with a space, and the app's data folder in it, as Electron names it. */
const ROOTS = {
  home: '/Users/John Smith',
  userData: '/Users/John Smith/Library/Application Support/Native AI Coordinator',
};
const PRIVATE = /John|Smith|private-project|My Projects|secret plan|notes\.md|Library|Application|Support|Coordinator|native-bridge|host\.json|claude/;

test('a path in the home folder leaves no part of itself, spaces included, and says it was in the home folder', () => {
  for (const [message, expected] of [
    ["ENOENT: no such file or directory, realpath '/Users/John Smith/private-project'",
      "ENOENT: no such file or directory, realpath '[home]/…'"],
    ["EACCES: permission denied, open '/Users/John Smith/My Projects/secret plan/notes.md'",
      "EACCES: permission denied, open '[home]/…'"],
    ['spawn /Users/John Smith/.local/bin/claude ENOENT', 'spawn [home]/… ENOENT'],
    ['the folder /Users/John Smith is not writable', 'the folder [home] is not writable'],
    ["load failed for 'file:///Users/John Smith/My Projects/x' here", "load failed for '[home]/…' here"],
  ] as const) {
    const redacted = redactedMessage(new Error(message), ROOTS);
    assert.equal(redacted, expected);
    assert.doesNotMatch(redacted, PRIVATE, message);
  }
});

test('a path in the home folder ends before a URL later in the message, as any other path does', () => {
  assert.equal(redactedMessage(new Error('read /Users/John Smith/notes.md with token=abc123 at file:///tmp/x failed'),
    ROOTS), 'read [home]/… with token=[REDACTED] at [private path] failed');
  assert.equal(redactedMessage(new Error('open /Users/John Smith/My Projects/x then see https://example.com/help'),
    ROOTS), 'open [home]/… then see [private url]');
  assert.equal(redactedMessage(new Error('open /opt/My Projects/x then see https://example.com/help'), ROOTS),
    'open [private path] then see [private url]');
});

test('a path in the app\'s data folder says it was there, and nothing more of it', () => {
  const message = "EEXIST: file already exists, mkdir '/Users/John Smith/Library/Application Support/Native AI " +
    "Coordinator/native-bridge'";
  assert.equal(redactedMessage(new Error(message), ROOTS), "EEXIST: file already exists, mkdir '[user-data]/…'");
  assert.equal(redactedMessage(`open ${ROOTS.userData} failed`, ROOTS), 'open [user-data] failed');
});

test('a folder that only begins with a known one is not taken for it, and other paths, file URLs and secrets stay hidden', () => {
  const sibling = redactedMessage(new Error("open '/Users/John Smithson/plan.md' failed"), ROOTS);
  assert.doesNotMatch(sibling, /\[home\]/);
  assert.match(sibling, /^open '\[private path\]/);
  assert.equal(redactedMessage(new Error('open /private/user/project/secret.txt failed; token=abc123'), ROOTS),
    'open [private path] failed; token=[REDACTED]');
  assert.equal(redactedMessage(new Error('load failed for file:///Users/John%20Smith/x here'), ROOTS),
    'load failed for [private path] here');
  assert.equal(redactedMessage(new Error('read C:\\Users\\person\\private.txt failed; password=hunter2'), ROOTS),
    'read [private path] failed; password=[REDACTED]');
});

test('a message redacted twice reads as redacted once, as one passed from the utility to a window is', () => {
  for (const message of [
    "ENOENT: no such file or directory, realpath '/Users/John Smith/private-project'",
    "EEXIST: file already exists, mkdir '/Users/John Smith/Library/Application Support/Native AI Coordinator/x/y'",
    'spawn /Users/John Smith/.local/bin/claude ENOENT; token=abc',
  ]) {
    const once = redactedMessage(new Error(message), ROOTS);
    assert.equal(redactedMessage(new Error(once), ROOTS), once);
  }
});

test('a home folder reported empty, or as the filesystem root, takes no path for one in it', () => {
  for (const home of ['', '/']) {
    assert.equal(redactedMessage(new Error("open '/opt/tools/x' failed: EACCES"), { home, userData: '/var/app data' }),
      "open '[private path]' failed: EACCES");
  }
});

test('the known folders are the home folder the operating system reports and the data folder the caller names', () => {
  const roots = privateRoots('/srv/app data');
  assert.equal(roots.home, homedir());
  assert.equal(redactedMessage(new Error(`open '${join(homedir(), 'My Projects', 'secret plan.md')}' failed`), roots),
    "open '[home]/…' failed");
  assert.equal(redactedMessage(new Error("mkdir '/srv/app data/My Projects/x' failed"), roots),
    "mkdir '[user-data]/…' failed");
});

test('a Windows home folder with a space is taken out whole, its backslashes and drive letter included', () => {
  const windows = {
    home: 'C:\\Users\\John Smith', userData: 'C:\\Users\\John Smith\\AppData\\Roaming\\Native AI Coordinator',
  };
  for (const [message, expected] of [
    ["EPERM: operation not permitted, open 'C:\\Users\\John Smith\\My Projects\\secret plan\\notes.md'",
      "EPERM: operation not permitted, open '[home]/…'"],
    ["EBUSY: resource busy or locked, rmdir 'C:\\Users\\John Smith\\AppData\\Roaming\\Native AI Coordinator\\x'",
      "EBUSY: resource busy or locked, rmdir '[user-data]/…'"],
    ['spawn C:\\Users\\John Smith\\.local\\bin\\claude.exe ENOENT', 'spawn [home]/… ENOENT'],
  ] as const) {
    const redacted = redactedMessage(new Error(message), windows);
    assert.equal(redacted, expected);
    assert.doesNotMatch(redacted, PRIVATE, message);
  }
});

test('a double-quoted path in the home folder ends at its closing double quote, past an apostrophe in it', () => {
  const redacted = redactedMessage(new Error('fatal: cannot change to "/Users/John Smith/John\'s Notes/plan"'), ROOTS);
  assert.equal(redacted, 'fatal: cannot change to "[home]/…"');
  assert.doesNotMatch(redacted, /Notes|plan/);
});

test('the product\'s own slash-joined ids and paths relative to a workspace stay readable', () => {
  for (const message of [
    'The planner openai/chat/gpt-6/high is offered by no saved account.',
    "The target 'anthropic/chat/claude-opus-5/high' is unavailable: its latest check did not find it signed in",
    'gemini/deep_research/gemini-3-pro/provider_default (gemini/chat/gemini-3-pro/high) is busy',
    'wrote acme-merger/notes/plan.md, then read ./drafts/q4/summary.md and ../shared/brief.md',
  ]) assert.equal(redactedMessage(new Error(message), ROOTS), message);
});

test('a slash right after a letter, a digit, \'.\', \'_\' or \'-\' starts no path', () => {
  const message = 'wrote notes/q4/plan.md, q4/a/b.md, ./a/b.md, build_/a/b.md and draft-/a/b.md';
  assert.equal(redactedMessage(new Error(message), ROOTS), message);
});

test('a path keeps its line and column, and a "//" path or a file URL in capitals is taken out whole', () => {
  for (const [message, expected] of [
    ['at /opt/app/main.js:12:5', 'at [private path]:12:5'],
    ['open //server/share/plan.md failed', 'open [private path] failed'],
    ['load FILE:///opt/app/page.html failed', 'load [private path] failed'],
  ] as const) assert.equal(redactedMessage(new Error(message), ROOTS), expected);
});

test('a URL is taken out whole, its scheme, host, port, path and query included', () => {
  for (const [message, expected] of [
    ['fetch https://chatgpt.com/backend-api/conversation failed', 'fetch [private url] failed'],
    ['connect ws://127.0.0.1:9222/devtools/browser/4f2a refused', 'connect [private url] refused'],
    ["load 'chrome-extension://abcdefgh/page.html' failed", "load '[private url]' failed"],
    ['redirected to https://user:hunter2@accounts.example.com?next=plan', 'redirected to [private url]'],
    ['opened https://chatgpt.com/c/5e7d21, then HTTP://claude.ai/', 'opened [private url] then [private url]'],
  ] as const) assert.equal(redactedMessage(new Error(message), ROOTS), expected);
});

test('an absolute path or URL whose names hold spaces is taken out to the first space past its last slash', () => {
  for (const [message, expected] of [
    ['artifact path is a link: /Volumes/Work Drive/acme-merger/notes.md', 'artifact path is a link: [private path]'],
    ["ENOENT: no such file or directory, open '/Volumes/My Work Drive/plan/x.md'",
      "ENOENT: no such file or directory, open '[private path]'"],
    ['spawn C:\\Program Files\\Tools\\tool.exe ENOENT', 'spawn [private path] ENOENT'],
    ['load file:///Volumes/Work Drive/acme-merger/app.html failed', 'load [private path] failed'],
    ['open https://drive.example.com/My Folder/plan.md failed', 'open [private url] failed'],
  ] as const) assert.equal(redactedMessage(new Error(message), ROOTS), expected);
  // Past a known folder, an unquoted path's names after a space are not shown either.
  assert.doesNotMatch(redactedMessage(new Error('spawn /Users/John Smith/My Tools/claude ENOENT'), ROOTS),
    /Tools|claude/);
});

test('a quoted path in the home folder ends at a closing quote followed by the end, a space or punctuation, past ' +
  'an apostrophe in a name', () => {
  for (const [message, expected] of [
    ["open '/Users/John Smith/Mom's Photos/x.md'", "open '[home]/…'"],
    ["EACCES: permission denied, open '/Users/John Smith/Mom's Photos/x.md': not allowed",
      "EACCES: permission denied, open '[home]/…': not allowed"],
    ["rename '/Users/John Smith/Dad's/a.md' -> '/Users/John Smith/b.md'", "rename '[home]/…' -> '[home]/…'"],
    ["could not read ('/Users/John Smith/O'Brien/plan.md').", "could not read ('[home]/…')."],
  ] as const) {
    const redacted = redactedMessage(new Error(message), ROOTS);
    assert.equal(redacted, expected);
    assert.doesNotMatch(redacted, /Photos|Brien|plan\.md|x\.md/, message);
  }
});

test('a quoted path in the home folder ends past an apostrophe in a name whichever punctuation follows its close', () => {
  for (const after of '.,:;!?)]}>"`') {
    const redacted = redactedMessage(new Error(`open '/Users/John Smith/Mom's Photos/x.md'${after} retrying`), ROOTS);
    assert.equal(redacted, `open '[home]/…'${after} retrying`);
  }
});

/** A seeded sequence of numbers in [0, 1), so a failing case can be run again from its seed. */
function sequence(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

test('no absolute path, known folder, file URL, URL or secret is shown in any setting a message puts it in', () => {
  // Each form is masked whole: every name in it is a marker that must not be shown. A marker is "s<n>k" inside a name
  // of the characters a path's names are made of; a word ("w" and three of a to h) is no marker.
  const contexts: ReadonlyArray<readonly [string, string]> = [
    ['', ''], ['open ', ' failed'], ["open '", "' failed"], ['spawn "', '"'], ['(', ')'], ['[', '],'],
    ['path=', ';'], ['ENOENT: ', ': not found'], ['line\n', '\nnext'], ['at ', ':12:5'], ['<', '>'], ['`', '`.'],
    ['The planner openai/chat/gpt-6/high read ', ' first'],
  ];
  const forms: ReadonlyArray<(name: () => string, word: () => string) => string> = [
    (name) => `/${name()}/${name()}`,
    (name) => `/${name()}/${name()}/${name()}/${name()}`,
    (name) => `//${name()}/${name()}/${name()}`,
    (name) => `C:\\${name()}\\${name()}`,
    // As JSON with escaped slashes, and with escaped backslashes, writes them.
    (name) => `\\/${name()}\\/${name()}`,
    (name) => `C:\\\\${name()}\\\\${name()}`,
    (name) => `d:/${name()}/${name()}/${name()}`,
    (name) => `~/${name()}/${name()}`,
    (name, word) => `~${word()}/${name()}/${name()}`,
    (name) => `${ROOTS.home}/${name()}`,
    (name) => `${ROOTS.home}/${name()}/${name()}`,
    () => ROOTS.home,
    (name) => `${ROOTS.userData}/${name()}`,
    (name) => `file://${ROOTS.home}/${name()}`,
    (name) => `file:///${name()}/${name()}`,
    (name) => `file:///${name()}`,
    (name) => `https://${name()}.example/${name()}/${name()}`,
    (name) => `http://${name()}/${name()}?q=${name()}`,
    (name) => `wss://${name()}/${name()}`,
    // A name with spaces: the path runs on past it, so the names after its next slash are hidden too.
    (name, word) => `/${name()}/${word()} ${word()}/${name()}/${name()}`,
    (name, word) => `/${name()}/${word()} ${word()} ${word()}/${name()}/${name()}`,
    (name, word) => `file:///${name()}/${word()} ${word()}/${name()}/${name()}`,
    (name, word) => `file://C:\\${word()} ${word()}/${name()}/${name()}`,
    (name, word) => `https://${name()}/${word()} ${word()}/${name()}/${name()}`,
    (name) => `token=${name()}`,
    (name) => `password: ${name()}`,
    (name) => `secret=${name()}/${name()}/${name()}`,
    (name) => `cookie = ${name()}`,
  ];
  const letters = 'abcdefghijklmnopqrstuvwxyz0123456789._-';
  for (let seed = 1; seed <= 40; seed += 1) {
    const next = sequence(seed);
    const pick = (count: number, from = letters) =>
      Array.from({ length: count }, () => from[Math.floor(next() * from.length)]).join('');
    for (const [prefix, suffix] of contexts) {
      for (const form of forms) {
        const markers: string[] = [];
        const name = () => {
          const marker = `s${markers.length}k`;
          markers.push(marker);
          return `${pick(Math.floor(next() * 3))}${marker}${pick(Math.floor(next() * 4))}`;
        };
        const message = `${prefix}${form(name, () => `w${pick(3, 'abcdefgh')}`)}${suffix}`;
        const redacted = redactedMessage(new Error(message), ROOTS);
        for (const marker of markers) assert.ok(!redacted.includes(marker), `seed ${seed}: ${message} -> ${redacted}`);
        assert.doesNotMatch(redacted, PRIVATE, `seed ${seed}: ${message} -> ${redacted}`);
      }
    }
  }
});

test('a path whose names hold a quote, a colon, a tab, a no-break space or two spaces shows none of its names', () => {
  // A name may end early at one of these characters; the names after it are hidden too.
  for (const [message, shown] of [
    ["open '/Volumes/John's Passport/Backups/secret-project/plan.md' failed", "open '[private path]' failed"],
    ['copy /var/backups/2026-10-25T10:23:45/secret-project/plan.md', 'copy [private path]'],
    ["open '/Users/John Smith/Kids' Photos/secret-project/x.md'", null],
    ['spawn /Users/John Smith/My\tTools/claude ENOENT', null],
  ] as const) {
    const redacted = redactedMessage(new Error(message), ROOTS);
    if (shown) assert.equal(redacted, shown);
    assert.doesNotMatch(redacted, /Passport|Backups|secret-project|plan\.md|Photos\/|x\.md|claude|John|Smith/, redacted);
  }
  const extras = ["'", ':', '"', '`', '\t', '\u00a0', '  ', ' ', '(', ',', '&', '@', '#', '=', '%', ';', '[', ']', 'é'];
  const starts = [
    (name: string) => `/${name}`, (name: string) => `/opt/${name}`, (name: string) => `${ROOTS.home}/${name}`,
    (name: string) => `${ROOTS.userData}/${name}`, (name: string) => `file:///opt/${name}`,
    (name: string) => `https://x.example/${name}`, (name: string) => `C:/Data/${name}`, (name: string) => `~/${name}`,
  ];
  const settings = [['open ', ' failed'], ["open '", "' failed"], ['open "', '"'], ['(', ')'], ['', '']] as const;
  for (const extra of extras) {
    for (const start of starts) {
      for (const [prefix, suffix] of settings) {
        for (const depth of [1, 2, 3]) {
          const markers = Array.from({ length: depth }, (_, index) => `m${index}k`);
          const message = `${prefix}${start(`Ab${extra}cd`)}/${markers.join('/')}${suffix}`;
          const redacted = redactedMessage(new Error(message), ROOTS);
          for (const marker of markers) assert.ok(!redacted.includes(marker), `${JSON.stringify(message)} -> ${redacted}`);
        }
      }
    }
  }
  // Node names both paths of a rename, each quoted: each is taken out alone, and what lies between stays.
  assert.equal(redactedMessage(new Error("EXDEV: cross-device link not permitted, rename '/Volumes/Work Drive/a.md' -> " +
    "'/opt/backups/a.md'"), ROOTS), "EXDEV: cross-device link not permitted, rename '[private path]' -> '[private path]'");
  // An id stays readable, quoted or not, and so does a line and column after a path.
  assert.equal(redactedMessage(new Error("target 'openai/chat/gpt-6/high': unavailable"), ROOTS),
    "target 'openai/chat/gpt-6/high': unavailable");
  assert.equal(redactedMessage(new Error('at /a/b/c.ts:10:5'), ROOTS), 'at [private path]:10:5');
});

test('a long run of slashes, of a scheme\'s characters or of unclosed quoted paths in the home folder is read ' +
  'through once', () => {
  for (const message of [
    `/${'/'.repeat(200_000)} `,
    `${'a'.repeat(200_000)}:`,
    'a+'.repeat(100_000),
    "'/Users/John Smith/x ".repeat(10_000),
    "'/opt/x ".repeat(20_000),
  ]) {
    const started = performance.now();
    redactedMessage(new Error(message), ROOTS);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1_000, `${JSON.stringify(message.slice(0, 24))}… took ${Math.round(elapsed)} ms`);
  }
});
