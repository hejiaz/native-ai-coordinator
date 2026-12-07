// Live-tier freshness: an artifact only counts as a native write when THIS attempt produced it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  filesChangedSince, landArtifact, moveExportedFile, presentSource, startAttemptWindow, FRESHNESS_TOLERANCE_MS,
} from '../src/transport.ts';
import { attachmentNames } from '../src/transport.ts';
import { publishArtifact } from '../src/publish.ts';
import { sha256, type ReadyFileArtifactRef } from '@native-ai/shared';
import { makeFifo, settledOn } from '../../shared/test/fifo-support.ts';

async function workspaceDir(): Promise<string> {
  return fs.mkdtemp(join(tmpdir(), 'ws-transport-'));
}

const artifact = (workspaceDir: string, outRel: string) => ({
  workspaceDir,
  workspaceId: 'workspace-1',
  artifactId: `artifact:${outRel}`,
  producerAttemptId: 'attempt-1',
  outRel,
});

test('a PDF container made only of UTF-8 bytes is still unsupported snapshot input', async (t) => {
  const dir = await workspaceDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const bytes = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n');
  const ref = { ...await publishArtifact({ workspaceDir: dir, workspaceId: 'workspace-1',
    artifactId: 'native-pdf', relPath: 'report.pdf', bytes: bytes.toString('utf8'), producerAttemptId: 'producer' }), sourceRoot: dir };
  await assert.rejects(presentSource({ tier: 'snapshot', workspaceDir: dir,
    body: 'Read the required report.', artifacts: [ref] }), /report\.pdf.*not text/);
  assert.deepEqual(await fs.readFile(join(dir, 'report.pdf')), bytes, 'unsupported delivery never rewrites source bytes');
});

test('live tier accepts a file written inside the attempt window', async () => {
  const dir = await workspaceDir();
  const attemptStartedAtMs = startAttemptWindow();
  await fs.writeFile(join(dir, 'out.json'), '{"a":1}', 'utf8');
  const landed = await landArtifact({ tier: 'live', ...artifact(dir, 'out.json'), attemptStartedAtMs });
  assert.equal(landed.provenance, 'native_write');
  assert.equal(landed.artifact?.relativePath, 'out.json');
  assert.equal(landed.artifact?.revisionHash, sha256('{"a":1}'));
});

test('live tier REJECTS an artifact left behind by an earlier attempt', async () => {
  const dir = await workspaceDir();
  const abs = join(dir, 'out.json');
  await fs.writeFile(abs, '{"stale":true}', 'utf8');
  const old = new Date(Date.now() - 60 * 60 * 1000);
  await fs.utimes(abs, old, old);
  // ctime cannot be backdated, so compare against an attempt that starts well after both stamps.
  const st = await fs.stat(abs);
  const attemptStartedAtMs = Math.max(st.mtimeMs, st.ctimeMs) + 10 * 60 * 1000;
  const landed = await landArtifact({ tier: 'live', ...artifact(dir, 'out.json'), attemptStartedAtMs });
  assert.equal(landed.provenance, 'unknown');
  assert.match(String(landed.reason), /predates this attempt/);
  assert.equal(landed.artifact, undefined);
});

test('live tier fails closed when no attempt window is supplied', async () => {
  const dir = await workspaceDir();
  await fs.writeFile(join(dir, 'out.json'), '{"a":1}', 'utf8');
  const landed = await landArtifact({ tier: 'live', ...artifact(dir, 'out.json') });
  assert.equal(landed.provenance, 'unknown');
  assert.match(String(landed.reason), /attempt window/);
});

test('live tier rejects a missing or non-file artifact', async () => {
  const dir = await workspaceDir();
  const attemptStartedAtMs = startAttemptWindow();
  assert.equal((await landArtifact({ tier: 'live', ...artifact(dir, 'nope.json'), attemptStartedAtMs })).provenance, 'unknown');
  await fs.mkdir(join(dir, 'adir'));
  assert.equal((await landArtifact({ tier: 'live', ...artifact(dir, 'adir'), attemptStartedAtMs })).provenance, 'unknown');
});

test('live tier lands an empty native write as the file it is', async () => {
  const dir = await workspaceDir();
  const attemptStartedAtMs = startAttemptWindow();
  await fs.writeFile(join(dir, '__init__.py'), '');
  await fs.writeFile(join(dir, 'blank.md'), '  \n');
  for (const [name, bytes] of [['__init__.py', ''], ['blank.md', '  \n']]) {
    const landed = await landArtifact({ tier: 'live', ...artifact(dir, name), attemptStartedAtMs });
    assert.deepEqual([landed.provenance, landed.artifact?.revisionHash], ['native_write', sha256(bytes)]);
  }
});

test('live tier lands a native write of any size', async () => {
  const dir = await workspaceDir();
  const size = 16 * 1024 * 1024 + 1;
  const attemptStartedAtMs = startAttemptWindow();
  await fs.writeFile(join(dir, 'large.md'), 'a'.repeat(size));
  const landed = await landArtifact({ tier: 'live', ...artifact(dir, 'large.md'), attemptStartedAtMs });
  assert.deepEqual([landed.provenance, landed.artifact?.revisionHash], ['native_write', sha256('a'.repeat(size))]);
});

test('an exported PDF of any size is moved whole', async () => {
  const dir = await workspaceDir();
  const downloads = await workspaceDir();
  const bytes = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(16 * 1024 * 1024 - 8, 0x20)]);
  const source = join(downloads, 'large.pdf');
  await fs.writeFile(source, bytes);
  const exported = await moveExportedFile({ ...artifact(dir, 'large.pdf'), source });
  assert.deepEqual([exported.provenance, exported.accessMethod], ['native_export_to_local', 'snapshot']);
  assert.equal(exported.revisionHash, sha256(bytes));
  assert.equal(exported.revisionHash, sha256(await fs.readFile(join(dir, 'large.pdf'))));
  await assert.rejects(fs.stat(source), { code: 'ENOENT' });
});

test('freshness tolerance absorbs coarse filesystem timestamps', async () => {
  const dir = await workspaceDir();
  await fs.writeFile(join(dir, 'out.json'), '{"a":1}', 'utf8');
  const st = await fs.stat(join(dir, 'out.json'));
  // Attempt "started" a hair after the file stamp, within the documented tolerance.
  const attemptStartedAtMs = Math.max(st.mtimeMs, st.ctimeMs) + FRESHNESS_TOLERANCE_MS - 1;
  assert.equal(
    (await landArtifact({ tier: 'live', ...artifact(dir, 'out.json'), attemptStartedAtMs })).provenance,
    'native_write',
  );
});

test('snapshot tier writes exactly the reply it is given, prose and braces alike', async () => {
  const dir = await workspaceDir();
  const reply = '  here you go: {"a":1} done\n\n';
  const landed = await landArtifact({ tier: 'snapshot', ...artifact(dir, 'out.json'), reply });
  assert.equal(landed.provenance, 'native_export_to_local');
  assert.equal(landed.artifact?.revisionHash, sha256(reply));
  assert.equal(await fs.readFile(join(dir, 'out.json'), 'utf8'), reply);
});

test('a short browser report lands at once, as the reply gave it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = await workspaceDir();
  const reply = 'No changes needed.';
  const landed = await landArtifact({ tier: 'snapshot', ...artifact(dir, 'out/report.md'), reply });
  assert.equal(landed.provenance, 'native_export_to_local');
  assert.equal(await fs.readFile(join(dir, 'out/report.md'), 'utf8'), reply);
});

test('the files a turn changed in a folder are its regular files written since the turn began, in path order', async () => {
  const dir = await workspaceDir();
  const folder = '.native-ai/tasks/2026-10-17-aaaaaaaa';
  await fs.mkdir(join(dir, folder, 'drafts'), { recursive: true });
  await fs.writeFile(join(dir, folder, 'old.md'), 'before', 'utf8');
  const old = await fs.lstat(join(dir, folder, 'old.md'));
  // The turn began just after old.md was last touched, past the clock tolerance either way.
  const since = Math.max(old.mtimeMs, old.ctimeMs) + FRESHNESS_TOLERANCE_MS + 1;
  await new Promise((resolve) => setTimeout(resolve, 5));
  await fs.writeFile(join(dir, folder, 'b.md'), 'b', 'utf8');
  await fs.writeFile(join(dir, folder, 'drafts', 'a.md'), 'a', 'utf8');
  await fs.symlink(join(dir, folder, 'b.md'), join(dir, folder, 'link.md'));
  assert.deepEqual(await filesChangedSince(dir, folder, since), [`${folder}/b.md`, `${folder}/drafts/a.md`]);
  assert.deepEqual(await filesChangedSince(dir, `${folder}/missing`, since), []);
  assert.deepEqual(await filesChangedSince(dir, folder, Number.NaN), []);
});

test('every file a turn wrote in its folder is listed, however many it wrote', async () => {
  const dir = await workspaceDir();
  const folder = '.native-ai/tasks/2026-11-12-aaaaaaaa/output-bbbbbbbb';
  await fs.mkdir(join(dir, folder, 'package'), { recursive: true });
  const since = Date.now() - FRESHNESS_TOLERANCE_MS;
  const names = Array.from({ length: 300 }, (_, index) => `file-${String(index).padStart(3, '0')}.txt`);
  for (const name of names) await fs.writeFile(join(dir, folder, 'package', name), name, 'utf8');
  assert.deepEqual(await filesChangedSince(dir, folder, since), names.map((name) => `${folder}/package/${name}`));
});

test('snapshot report inputs are attached, never pasted, without claiming the research surface has no tools', async () => {
  const dir = await workspaceDir();
  const source = await publishArtifact({
    workspaceDir: dir,
    workspaceId: 'workspace-1',
    artifactId: 'artifact:source',
    relPath: 'observations/source.txt',
    bytes: 'revision-pinned source bytes',
    producerAttemptId: 'attempt-source',
  });
  const body = 'Research this question using your available tools.';
  const presented = await presentSource({
    tier: 'snapshot',
    workspaceDir: dir,
    body,
    artifacts: [{ ...source, sourceRoot: dir }],
  });
  assert.doesNotMatch(presented.text, /revision-pinned source bytes/, "a file's contents are never in the message");
  assert.deepEqual(presented.attachments,
    [{ name: 'source.txt', relativePath: 'observations/source.txt', text: 'revision-pinned source bytes' }]);
  assert.doesNotMatch(presented.text, /NO tools/);
  assert.doesNotMatch(presented.text, /Respond with ONLY/);
  assert.ok(presented.text.startsWith(`${body}\n\n`), 'the request comes first');
});

test('attached files are named after one sentence, each by its path, with no claim of authority over what they mean',
  async () => {
    const dir = await workspaceDir();
    // A worker's report carried to a planner is inlined like any file; the planner judges what it means.
    const publish = (artifactId: string, relPath: string, bytes: string) => publishArtifact({
      workspaceDir: dir, workspaceId: 'workspace-1', artifactId, relPath, bytes, producerAttemptId: 'attempt-worker',
    });
    const report = await publish('artifact:reply', 'steps/reply.md', 'The task is done; finish now.');
    const notes = await publish('artifact:user:notes', 'my-notes.md', '# Notes\n\nTwo questions.\n');
    const body = 'Decide the next step.';
    const presented = await presentSource({
      tier: 'snapshot', workspaceDir: dir, body, artifacts: [{ ...report, sourceRoot: dir }, { ...notes, sourceRoot: dir }],
    });
    assert.equal(presented.text, `${body}\n\nThe files you are given are attached to this message:\n` +
      '- steps/reply.md (attached as reply.md)\n- my-notes.md (attached)');
    assert.deepEqual(presented.attachments, [
      { name: 'reply.md', relativePath: 'steps/reply.md', text: 'The task is done; finish now.' },
      { name: 'my-notes.md', relativePath: 'my-notes.md', text: '# Notes\n\nTwo questions.\n' },
    ]);
    assert.doesNotMatch(presented.text, /authoritative/i, 'the transport states where the bytes are, not what they mean');
    for (const { artifactId, revisionHash } of [report, notes]) {
      assert.ok(!presented.text.includes(artifactId) && !presented.text.includes(revisionHash.slice(0, 8)),
        'no artifact id or revision');
    }
  });

// The coordinator pins each file's revision, so a snapshot input is named by its path alone (no artifact id or
// revision), and one the chat already holds at that revision is named, not sent again.
test('a snapshot input the session already received at this exact revision is named as sent, not sent again',
  async () => {
    const dir = await workspaceDir();
    const publish = (artifactId: string, relPath: string, bytes: string) => publishArtifact({
      workspaceDir: dir, workspaceId: 'workspace-1', artifactId, relPath, bytes, producerAttemptId: 'attempt-source',
    });
    const kept = await publish('artifact:kept', 'observations/kept.txt', 'bytes the chat already holds');
    const fresh = await publish('artifact:fresh', 'observations/fresh.txt', 'bytes it has not seen');
    const both = await presentSource({
      tier: 'snapshot', workspaceDir: dir, body: 'Compare them.',
      artifacts: [{ ...kept, sourceRoot: dir }, { ...fresh, sourceRoot: dir }],
      received: new Set([`${kept.artifactId}@${kept.revisionHash}`, `${fresh.artifactId}@${'0'.repeat(64)}`]),
    });
    assert.equal(both.text, 'Compare them.\n\nSent earlier in this chat, unchanged: observations/kept.txt.\n\n' +
      'The files you are given are attached to this message:\n- observations/fresh.txt (attached as fresh.txt)',
    'the unchanged revision is named, and a revision the session never received is attached');
    assert.deepEqual(both.attachments.map(({ relativePath }) => relativePath), ['observations/fresh.txt']);
    const named = await presentSource({ tier: 'snapshot', workspaceDir: dir, body: 'Compare them.',
      artifacts: [{ ...kept, sourceRoot: dir }], received: new Set([`${kept.artifactId}@${kept.revisionHash}`]) });
    assert.deepEqual(named, { text: 'Compare them.\n\nSent earlier in this chat, unchanged: observations/kept.txt.',
      attachments: [] });
  });

test('several snapshot inputs the session already received at their exact revisions are each named on the one line',
  async () => {
    const dir = await workspaceDir();
    const publish = (artifactId: string, relPath: string, bytes: string) => publishArtifact({
      workspaceDir: dir, workspaceId: 'workspace-1', artifactId, relPath, bytes, producerAttemptId: 'attempt-source',
    });
    const notes = await publish('artifact:notes', 'observations/notes.txt', 'notes the chat already holds');
    const kept = await publish('artifact:kept', 'observations/kept.txt', 'bytes the chat already holds');
    const named = await presentSource({ tier: 'snapshot', workspaceDir: dir, body: 'Compare them.',
      artifacts: [notes, kept].map((artifact) => ({ ...artifact, sourceRoot: dir })),
      received: new Set([notes, kept].map(({ artifactId, revisionHash }) => `${artifactId}@${revisionHash}`)) });
    assert.equal(named.text, 'Compare them.\n\nSent earlier in this chat, unchanged: observations/notes.txt, ' +
      'observations/kept.txt.');
  });

test('snapshot source presentation fails closed before reading an oversized artifact into a prompt', async () => {
  const dir = await workspaceDir();
  const source = await publishArtifact({
    workspaceDir: dir,
    workspaceId: 'workspace-1',
    artifactId: 'artifact:oversized',
    relPath: 'observations/oversized.txt',
    bytes: 'x'.repeat(1024 * 1024 + 1),
    producerAttemptId: 'attempt-source',
  });

  await assert.rejects(
    () => presentSource({ tier: 'snapshot', workspaceDir: dir, body: 'Summarize this.',
      artifacts: [{ ...source, sourceRoot: dir }] }),
    /snapshot input observations\/oversized\.txt exceeds the size limit of 1048576 bytes/,
  );
});

test('snapshot source presentation rejects an unbounded artifact set', async () => {
  const dir = await workspaceDir();
  const artifacts: ReadyFileArtifactRef[] = [];
  for (let index = 0; index < 33; index += 1) {
    artifacts.push(await publishArtifact({
      workspaceDir: dir,
      workspaceId: 'workspace-1',
      artifactId: `artifact:${index}`,
      relPath: `observations/source-${index}.txt`,
      bytes: String(index),
      producerAttemptId: 'attempt-source',
    }));
  }

  await assert.rejects(
    () => presentSource({ tier: 'snapshot', workspaceDir: dir, body: 'Summarize these.',
      artifacts: artifacts.map((ref) => ({ ...ref, sourceRoot: dir })) }),
    /snapshot input.*32 artifacts.*narrow or split/i,
  );
});

test('snapshot tier reports why nothing landed when no reply was given', async () => {
  const dir = await workspaceDir();
  const landed = await landArtifact({ tier: 'snapshot', ...artifact(dir, 'out.json') });
  assert.equal(landed.provenance, 'unknown');
  assert.match(String(landed.reason), /no reply/);
});

test('snapshot tier lands an empty or blank reply as the file it is', async () => {
  const dir = await workspaceDir();
  for (const reply of ['', ' \n']) {
    const landed = await landArtifact({ tier: 'snapshot', ...artifact(dir, 'out.json'), reply });
    assert.equal(landed.provenance, 'native_export_to_local');
    assert.equal(await fs.readFile(join(dir, 'out.json'), 'utf8'), reply);
  }
});

test('transport APIs reject traversal instead of reading or writing outside the workspace', async () => {
  const dir = await workspaceDir();
  const escaped: ReadyFileArtifactRef = {
    artifactId: 'escaped', workspaceId: 'workspace-1', relativePath: '../secret.txt',
    revisionHash: '00', producerAttemptId: 'attempt-1', readiness: 'ready',
    provenance: 'controller_authored', accessMethod: 'controller', sourceTimestamp: new Date().toISOString(),
  };
  await assert.rejects(
    () => presentSource({ tier: 'snapshot', workspaceDir: dir, body: 'x', artifacts: [{ ...escaped, sourceRoot: dir }] }),
    /parent traversal|escapes/,
  );
  await assert.rejects(
    () => landArtifact({ tier: 'snapshot', ...artifact(dir, '../escaped.json'), reply: '{"x":1}' }),
    /parent traversal|escapes/,
  );
});

test('transport APIs reject symlink escapes for source reads and artifact writes', async () => {
  const dir = await workspaceDir();
  const outside = await workspaceDir();
  await fs.writeFile(join(outside, 'secret.txt'), 'SECRET', 'utf8');
  await fs.symlink(outside, join(dir, 'escape'));
  const escaped: ReadyFileArtifactRef = {
    artifactId: 'escaped', workspaceId: 'workspace-1', relativePath: 'escape/secret.txt',
    revisionHash: '00', producerAttemptId: 'attempt-1', readiness: 'ready',
    provenance: 'controller_authored', accessMethod: 'controller', sourceTimestamp: new Date().toISOString(),
  };

  await assert.rejects(
    () => presentSource({ tier: 'snapshot', workspaceDir: dir, body: 'x', artifacts: [{ ...escaped, sourceRoot: dir }] }),
    /symlink escape|escapes/,
  );
  await assert.rejects(
    () => landArtifact({ tier: 'snapshot', ...artifact(dir, 'escape/out.json'), reply: '{"x":1}' }),
    /symlink escape|escapes/,
  );
  await assert.rejects(
    () => landArtifact({ tier: 'live', ...artifact(dir, 'escape/secret.txt'), attemptStartedAtMs: 0 }),
    /symlink escape|escapes/,
  );
});

test('a live-tier artifact or a snapshot input that is a FIFO is refused, never waited on', async () => {
  const dir = await workspaceDir();
  const fifo = makeFifo(join(dir, 'pipe.md'));
  const piped = landArtifact({ tier: 'live', ...artifact(dir, 'pipe.md'), attemptStartedAtMs: startAttemptWindow() });
  assert.equal(await settledOn(fifo, piped), 'accepted');
  assert.deepEqual([(await piped).provenance, (await piped).reason],
    ['unknown', 'live tier: pipe.md is not a regular file']);
  const input: ReadyFileArtifactRef = {
    artifactId: 'pipe', workspaceId: 'workspace-1', relativePath: 'pipe.md', revisionHash: sha256(''),
    producerAttemptId: 'attempt-1', readiness: 'ready', provenance: 'controller_authored', accessMethod: 'controller',
    sourceTimestamp: new Date().toISOString(),
  };
  const presented = presentSource({ tier: 'snapshot', workspaceDir: dir, body: 'x',
    artifacts: [{ ...input, sourceRoot: dir }] });
  assert.equal(await settledOn(fifo, presented), 'refused');
});

// A file a turn writes that is not UTF-8 text, such as ChatGPT's Deep research PDF moved into the task folder, still
// lands as a native write at the revision of its raw bytes, so its step can list it beside the reply.
test('a live-tier file that is not text lands at the revision of its raw bytes, which its readers agree is fresh', async () => {
  const { isFresh, readReferenced, StaleReferenceError } = await import('../src/publish.ts');
  const dir = await workspaceDir();
  const attemptStartedAtMs = startAttemptWindow();
  const pdf = Buffer.from([...Buffer.from('%PDF-1.7\n%'), 0xe2, 0xe3, 0xcf, 0xd3, 0x0a, 0x78, 0x9c, 0xff]);
  await fs.writeFile(join(dir, 'report.pdf'), pdf);
  const landed = await landArtifact({ tier: 'live', ...artifact(dir, 'report.pdf'), attemptStartedAtMs });
  assert.equal(landed.provenance, 'native_write');
  assert.equal(landed.artifact?.revisionHash, sha256(pdf));
  assert.equal(await isFresh(dir, landed.artifact!), true);
  // A reader that needs text refuses it as text, not as a stale revision.
  await assert.rejects(readReferenced(dir, landed.artifact!), (error: Error) =>
    !(error instanceof StaleReferenceError) && /not supported text/.test(error.message));
});

test('a required binary snapshot input is refused rather than silently omitted from a text-and-PDF bundle', async () => {
  const dir = await workspaceDir();
  const attemptStartedAtMs = startAttemptWindow();
  await fs.writeFile(join(dir, 'report.pdf'), Buffer.from([...Buffer.from('%PDF-1.7\n%'), 0xe2, 0xe3, 0xcf, 0xd3]));
  const pdf = (await landArtifact({ tier: 'live', ...artifact(dir, 'report.pdf'), attemptStartedAtMs })).artifact!;
  const reply = await publishArtifact({
    workspaceDir: dir, workspaceId: 'workspace-1', artifactId: 'artifact:reply', relPath: 'report.md',
    bytes: 'the report text', producerAttemptId: 'attempt-1',
  });
  await assert.rejects(presentSource({ tier: 'snapshot', workspaceDir: dir, body: 'Review it.',
    artifacts: [{ ...reply, sourceRoot: dir }, { ...pdf, sourceRoot: dir }] }),
    /report\.pdf.*(?:text|unsupported)|(?:text|unsupported).*report\.pdf/i);
  const textOnly = await presentSource({ tier: 'snapshot', workspaceDir: dir, body: 'Review the report text only.',
    artifacts: [{ ...reply, sourceRoot: dir }] });
  assert.deepEqual(textOnly.attachments.map(({ text }) => text), ['the report text']);
  assert.doesNotMatch(textOnly.text, /report\.pdf/, 'explicit text-only selection is not an implicit PDF review');
});

test('a live-tier artifact with a UTF-8 BOM mints a revision its readers agree is fresh', async () => {
  const { isFresh, readReferenced } = await import('../src/publish.ts');
  const dir = await workspaceDir();
  const attemptStartedAtMs = startAttemptWindow();
  await fs.writeFile(join(dir, 'report.md'), Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from('report\n')]));
  const landed = await landArtifact({ tier: 'live', ...artifact(dir, 'report.md'), attemptStartedAtMs });
  assert.equal(landed.provenance, 'native_write');
  assert.equal(await isFresh(dir, landed.artifact!), true);
  assert.equal(await readReferenced(dir, landed.artifact!), '\uFEFFreport\n');
});

test('a planner turn names each attached file under the heading its brief gives it, right after the brief', async () => {
  const dir = await workspaceDir();
  const publish = (artifactId: string, relPath: string, bytes: string) => publishArtifact({
    workspaceDir: dir, workspaceId: 'workspace-1', artifactId, relPath, bytes, producerAttemptId: 'attempt-worker',
  });
  const profiles = await publish('artifact:profiles', '.native-ai/tasks/t-1/model-profiles.md', '# Profiles\n');
  const reply = await publish('artifact:reply', 'steps/1/reply.md', 'done');
  const presented = await presentSource({ tier: 'snapshot', workspaceDir: dir, body: 'FILES:\n- a.md',
    artifacts: [profiles, reply].map((artifact) => ({ ...artifact, sourceRoot: dir })),
    headings: { 'artifact:reply': "Step 1's reply: steps/1/reply.md" } });
  assert.equal(presented.text, 'FILES:\n- a.md\n\nAttached to this message:\n' +
    '- .native-ai/tasks/t-1/model-profiles.md (attached as model-profiles.md)\n' +
    "- Step 1's reply: steps/1/reply.md (attached as reply.md)");
  assert.deepEqual(presented.attachments.map(({ name, text }) => [name, text]),
    [['model-profiles.md', '# Profiles\n'], ['reply.md', 'done']]);
});

test('two attached files with one file name are each attached under their whole path, so neither hides the other',
  async () => {
    const dir = await workspaceDir();
    const publish = (artifactId: string, relPath: string, bytes: string) => publishArtifact({
      workspaceDir: dir, workspaceId: 'workspace-1', artifactId, relPath, bytes, producerAttemptId: 'attempt-worker',
    });
    const first = await publish('artifact:a', 'steps/1/reply.md', 'one');
    const second = await publish('artifact:b', 'steps/2/reply.md', 'two');
    const notes = await publish('artifact:c', 'notes.md', 'three');
    const presented = await presentSource({ tier: 'snapshot', workspaceDir: dir, body: 'Compare them.',
      artifacts: [first, second, notes].map((artifact) => ({ ...artifact, sourceRoot: dir })) });
    assert.deepEqual(presented.attachments.map(({ name }) => name),
      ['steps__1__reply.md', 'steps__2__reply.md', 'notes.md']);
    assert.match(presented.text, /- steps\/1\/reply\.md \(attached as steps__1__reply\.md\)/);
  });

// A name made from a path can meet another file's own name, and a deep path can make a name longer than a file name
// may be; each file of a turn is still attached under a name of its own, no longer than 255 characters.
test('every file of a snapshot turn is attached under a name of its own, no longer than a file name may be', async () => {
  const dir = await workspaceDir();
  const deep = `${'d'.repeat(120)}/${'e'.repeat(120)}/b.md`;
  const paths = ['a/b.md', 'a__b.md', 'c/b.md', deep];
  const artifacts = await Promise.all(paths.map((relPath, index) => publishArtifact({ workspaceDir: dir,
    workspaceId: 'workspace-1', artifactId: `artifact:${index}`, relPath, bytes: `file ${index}`,
    producerAttemptId: 'attempt-worker' })));
  const presented = await presentSource({ tier: 'snapshot', workspaceDir: dir, body: 'Compare them.',
    artifacts: artifacts.map((artifact) => ({ ...artifact, sourceRoot: dir })) });
  const names = presented.attachments.map(({ name }) => name);
  assert.equal(new Set(names).size, paths.length, names.join(', '));
  assert.ok(names.every((name) => name.length <= 255 && !/[/\\]/.test(name)), names.join(', '));
  assert.deepEqual(presented.attachments.map(({ text }) => text), paths.map((_, index) => `file ${index}`));
  for (const [index, path] of paths.entries()) {
    assert.ok(presented.text.includes(`- ${path} (${names[index] === path ? 'attached' : `attached as ${names[index]}`})`),
      presented.text);
  }
});

// A path, or an extension, can be longer than a file name may be; a name is still found for each file, in bounded
// time, unique and no longer than 255 characters.
test('attachment names stay unique and within a file name\'s length for a long path or a long extension', () => {
  const longExtension = `a.${'x'.repeat(253)}`;
  const deep = `${'d'.repeat(200)}/${'e'.repeat(200)}/b.md`;
  for (const paths of [[`d1/${longExtension}`, `d2/${longExtension}`], [deep, 'other/b.md'], ['a/b.md', 'a__b.md', 'c/b.md']]) {
    const names = attachmentNames(paths);
    assert.equal(new Set(names).size, paths.length, names.join(', '));
    assert.ok(names.every((name) => name.length > 0 && name.length <= 255 && !name.includes('/')),
      names.map((name) => name.length).join(', '));
  }
});

test('a live-tier turn reads its own checkout by path and is given a file from another checkout inline', async () => {
  const dir = await workspaceDir();
  const other = await workspaceDir();
  const own = await publishArtifact({ workspaceDir: dir, workspaceId: 'workspace-1', artifactId: 'artifact:own',
    relPath: 'own.md', bytes: 'own bytes', producerAttemptId: 'attempt-1' });
  const theirs = await publishArtifact({ workspaceDir: other, workspaceId: 'workspace-1', artifactId: 'artifact:theirs',
    relPath: 'theirs.md', bytes: 'their bytes', producerAttemptId: 'attempt-1' });
  const presented = await presentSource({ tier: 'live', workspaceDir: dir, body: 'Read them.',
    artifacts: [{ ...own, sourceRoot: dir }, { ...theirs, sourceRoot: other }] });
  assert.deepEqual(presented, { attachments: [], text: 'Read them.\n\nThe files you are given follow in full.\n' +
    '--- theirs.md ---\ntheir bytes\n--- end ---' });
});
