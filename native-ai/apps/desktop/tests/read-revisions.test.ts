import assert from 'node:assert/strict';
import test from 'node:test';

import { artifactAuthorityRevision } from '../main/coordinator/internal-contracts.ts';
import { snapshotRevision } from '../main/coordinator/projections.ts';
import { updateStatusRevision } from '../main/privileged/helpers.ts';

test('a read revision is one hash of the value\'s canonical JSON, whatever order its keys were written in', () => {
  const value = { b: [{ d: 2, c: 1 }], a: 'x', unset: undefined };
  assert.equal(snapshotRevision(value), snapshotRevision({ a: 'x', b: [{ c: 1, d: 2 }] }));
  assert.notEqual(snapshotRevision(value), snapshotRevision({ a: 'x', b: [{ c: 1, d: 3 }] }));
  assert.ok(Number.isSafeInteger(snapshotRevision(value)) && snapshotRevision(value) >= 0);
});

test('artifact and update revisions are the same token over the fields they name', () => {
  const authority = { artifactId: 'artifact:one', relativePath: 'notes.md', revisionHash: 'a'.repeat(64) };
  assert.equal(artifactAuthorityRevision(authority), snapshotRevision(authority));
  assert.equal(artifactAuthorityRevision({ artifactId: 'artifact:one', relativePath: 'notes.md' }),
    snapshotRevision({ artifactId: 'artifact:one', relativePath: 'notes.md' }));
  const status = { state: 'deferred', version: '2.0.0', reason: 'a turn is running' } as const;
  assert.equal(updateStatusRevision(status), snapshotRevision(status));
});
