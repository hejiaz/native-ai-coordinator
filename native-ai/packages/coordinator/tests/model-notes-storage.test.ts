import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { SEED_MODEL_NOTES } from '@native-ai/policy';
import type { ModelNotes } from '@native-ai/shared';
import { CoordinatorDatabase, RevisionConflictError } from '../src/index.ts';

const AT = '2026-09-23T00:00:00.000Z';

function edited(base: ModelNotes, plannerInstructions: string): ModelNotes {
  return { ...structuredClone(base), plannerInstructions };
}

async function open(t: test.TestContext, prefix: string) {
  const userDataDir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(() => database.close());
  return { database, userDataDir };
}

test('model notes start from the shipped seed at revision 0 and save with optimistic revisions', async (t) => {
  const { database } = await open(t, 'native-ai-notes-');
  assert.deepEqual(await database.readModelNotes(), { revision: 0, notes: SEED_MODEL_NOTES, createdAt: null });

  const first = edited(SEED_MODEL_NOTES, 'Prefer the browser chat for research.');
  assert.deepEqual(await database.saveModelNotes(first, 0, AT), { revision: 1, notes: first, createdAt: AT });
  assert.deepEqual(await database.readModelNotes(), { revision: 1, notes: first, createdAt: AT });
  await assert.rejects(() => database.saveModelNotes(first, 0, AT), RevisionConflictError);
  await assert.rejects(() => database.saveModelNotes({ ...first, models: [{ providerId: 'x' }] }, 1, AT),
    /model notes\.models\[0\]/);
  assert.equal((await database.readModelNotes()).revision, 1, 'a rejected document writes nothing');
});

test('undo walks back one change at a time, reaching the seed, and never loses history', async (t) => {
  const { database } = await open(t, 'native-ai-notes-undo-');
  await assert.rejects(() => database.undoModelNotes(0, AT), /nothing to undo/);
  const [a, b] = [edited(SEED_MODEL_NOTES, 'A'), edited(SEED_MODEL_NOTES, 'B')];
  await database.saveModelNotes(a, 0, AT);
  await database.saveModelNotes(b, 1, AT);

  await assert.rejects(() => database.undoModelNotes(1, AT), RevisionConflictError);
  assert.deepEqual(await database.undoModelNotes(2, AT), { revision: 3, notes: a, createdAt: AT });
  assert.deepEqual((await database.undoModelNotes(3, AT)).notes, SEED_MODEL_NOTES);
  await assert.rejects(() => database.undoModelNotes(4, AT), /nothing to undo/);

  // A new change after undoing is itself undoable back to what preceded it.
  await database.saveModelNotes(b, 4, AT);
  assert.deepEqual((await database.undoModelNotes(5, AT)).notes, SEED_MODEL_NOTES);
});
