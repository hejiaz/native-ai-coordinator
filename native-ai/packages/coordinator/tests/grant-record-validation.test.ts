import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import type { GrantRecord } from '@native-ai/shared';
import { CoordinatorDatabase } from '../src/database.ts';
import { validateGrantRecord } from '../src/storage/validation/persisted-records.ts';

const AT = '2026-09-19T00:00:00.000Z';

test('grant persistence validates the complete record and kind-specific authority payload', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-grant-validation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir: root });
  t.after(() => database.close());
  await database.putWorkspace({
    workspaceId: 'workspace:one', rootPath: '/tmp/workspace-one', additionalRootPaths: [],
    displayName: 'Workspace', accountParticipation: [],
  }, AT);
  const valid: GrantRecord = {
    grantId: 'grant:transfer:one', workspaceId: 'workspace:one', kind: 'transfer', subjectId: 'target:one',
    state: 'active', revision: 1,
    payload: { sourceArtifactId: 'artifact:one', destinationRelativePath: 'out/one.md' },
    updatedAt: AT,
  };
  await database.putGrant(valid);
  assert.deepEqual(await database.listGrants('workspace:one'), [valid]);

  await assert.rejects(() => database.putGrant({
    ...valid, grantId: 'grant:transfer:bad-path', payload: { ...valid.payload, destinationRelativePath: '' },
  } as unknown as GrantRecord), /grant\.payload\.destinationRelativePath must be a non-empty string/);
  await assert.rejects(() => database.putGrant({
    ...valid, grantId: 'grant:bad-state', state: 'pending' as GrantRecord['state'],
  }), /grant\.state must be one of: active, revoked/);
  await assert.rejects(() => database.putGrant({
    ...valid, grantId: 'grant:bad-revision', revision: 0,
  }), /grant\.revision must be an integer/);

  const databasePath = database.databasePath;
  database.close();
  const raw = new DatabaseSync(databasePath);
  raw.prepare("UPDATE grants SET state='pending' WHERE grant_id=?").run(valid.grantId);
  raw.close();
  await assert.rejects(() => CoordinatorDatabase.open({ userDataDir: root }),
    /grant grant:transfer:one\.state must be one of: active, revoked/);
});

test('persisted record validation names the exact failing path in the shared wording', () => {
  const valid = {
    grantId: 'grant:transfer:one', workspaceId: 'workspace:one', kind: 'transfer', subjectId: 'target:one',
    state: 'active', revision: 1, updatedAt: AT,
    payload: { sourceArtifactId: 'artifact:one', destinationRelativePath: 'out/one.md' },
  };
  assert.doesNotThrow(() => validateGrantRecord(valid));
  for (const [changed, message] of [
    [{ extra: 1 }, 'grant.extra is not recognized'],
    [{ grantId: ' ' }, 'grant.grantId must be a non-empty string'],
    [{ grantId: 'grant\0one' }, 'grant.grantId must be a non-empty string'],
    [{ state: 'pending' }, 'grant.state must be one of: active, revoked'],
    [{ revision: 0 }, 'grant.revision must be an integer of at least 1'],
    [{ updatedAt: 'yesterday' }, 'grant.updatedAt must be a timestamp'],
  ] as const) {
    assert.throws(() => validateGrantRecord({ ...valid, ...changed }), new RegExp(message.replaceAll('.', '\\.')));
  }
  assert.throws(() => validateGrantRecord({
    ...valid, kind: 'data',
    payload: {
      target_id: 'target:one', surface_id: 'surface:one', account_binding_id: 'account:one',
      binding_id: 'data-binding:one', scopes: ['documents'], operations: ['read'],
      source: 'drive', account: 'account:drive', exportable: false,
    },
  }), /grant\.kind must be one of: /, 'no grant authorizes a data source');
  assert.throws(() => validateGrantRecord({ ...valid, kind: 'workspace', payload: {} }), /grant\.kind must be one of: /,
    'the workspace record alone names the accounts that take part in it');
});
