import assert from 'node:assert/strict';
import test from 'node:test';

import {
  accountSurfaceId,
  accountTargetPrefix,
  catalogTargetId,
  StrictJsonError,
  isArtifactReady,
  isAssignmentInFlight,
  isResolvedTarget,
  isInsideRoot,
  isSafeRelativePath,
  isTurnTerminal,
  parseCatalogTargetId,
  parseStrict,
  requiredOperationsForWorkerDispatch,
  sameResolvedTarget,
  sameSurfaceKey,
  sha256,
  type ArtifactState,
  type AssignmentState,
  type AttemptState,
  type NativeTurnState,
  type ResolvedTarget,
} from '../src/index.ts';

test('a surface id names its account binding first, and so does every target id of that surface', () => {
  const surfaceId = accountSurfaceId('account:one', 'openai/chat/model');
  assert.equal(surfaceId, 'account:one/openai/chat/model');
  assert.ok(catalogTargetId(surfaceId, 'high').startsWith(accountTargetPrefix('account:one')));
  assert.equal(catalogTargetId(surfaceId, 'high').startsWith(accountTargetPrefix('account')), false);
  assert.throws(() => accountSurfaceId('account/one', 'chat'), /must not contain \//);
  assert.throws(() => accountSurfaceId('', 'chat'), /account binding must be a nonempty string/);
});

test('catalog target ids have one canonical opaque encoding', () => {
  assert.equal(catalogTargetId('openai/codex/account', 'high effort'), 'openai/codex/account#high%20effort');
  assert.deepEqual(parseCatalogTargetId('openai/codex/account#high%20effort'), {
    surfaceId: 'openai/codex/account', effortId: 'high effort',
  });
  for (const malformed of [
    'surface-only', '#high', 'surface#', 'surface#high#extra', 'surface#high effort', 'surface#%zz',
  ]) assert.throws(() => parseCatalogTargetId(malformed), /catalog target identifier/, malformed);
  // A surface id may carry a provider's model id, so a target id is as long as its parts.
  const long = catalogTargetId('s'.repeat(600), 'effort value');
  assert.deepEqual(parseCatalogTargetId(long), { surfaceId: 's'.repeat(600), effortId: 'effort value' });
  // A '#'-bearing surface would produce an ambiguous, non-round-trippable target id
  // (e.g. 'surface#extra#high%20effort'), so construction must fail closed on it.
  assert.throws(
    () => catalogTargetId('surface#extra', 'high effort'),
    /catalog target identifier surface must not contain #/,
  );
});

test('resolved targets require an exact canonical catalog identity', () => {
  const target: ResolvedTarget = {
    targetId: catalogTargetId('surface-1', 'high effort'),
    surfaceId: 'surface-1',
    key: {
      providerId: 'provider-1', accountBindingId: 'account-1', nativeModeId: 'mode-1',
      modelId: 'model-1', effortId: 'high effort',
    },
  };
  assert.equal(isResolvedTarget(target), true);
  assert.equal(isResolvedTarget({ ...target, targetId: 'different#high%20effort' }), false);
  assert.equal(isResolvedTarget({ ...target, extra: true }), false);
  assert.equal(isResolvedTarget({ ...target, key: { ...target.key, extra: true } }), false);
});

test('portable relative paths reject every syntactic escape form', () => {
  for (const path of ['artifact.txt', 'nested/artifact.txt', 'name with spaces.txt']) {
    assert.equal(isSafeRelativePath(path), true, path);
  }
  for (const path of ['', '.', '..', './artifact', '../escape', 'nested/../escape', '/absolute',
    '\\absolute', 'C:drive-relative', 'C:\\absolute', 'nested\\artifact', 'nested//artifact', 'nul\0byte']) {
    assert.equal(isSafeRelativePath(path), false, path);
  }
});

test('containment admits paths strictly inside the root, and the root itself only when asked', () => {
  for (const path of ['/root/a', '/root/a/b', '/root/./a', '/root/a/../b']) {
    assert.equal(isInsideRoot('/root', path), true, path);
  }
  // A name beginning with two dots, such as `..hidden`, is refused too, conservatively.
  for (const path of ['/root', '/root/', '/', '/rooted/a', '/root/../escape', '/other/a', '/root/..hidden']) {
    assert.equal(isInsideRoot('/root', path), false, path);
  }
  assert.equal(isInsideRoot('/root', '/root', { allowRoot: true }), true);
  assert.equal(isInsideRoot('/root/', '/root/a/..', { allowRoot: true }), true);
  assert.equal(isInsideRoot('/root', '/rooted', { allowRoot: true }), false);
});

test('strict JSON accepts the JSON grammar and creates prototype-free objects', () => {
  const parsed = parseStrict(
    '{"text":"line\\n\\u263a","number":-12.5e2,"bool":true,"nil":null,"nested":{"items":[0,false]}}',
  ) as Record<string, unknown>;

  assert.equal(Object.getPrototypeOf(parsed), null);
  assert.deepEqual({
    ...parsed,
    nested: { ...(parsed.nested as Record<string, unknown>) },
  }, {
    text: 'line\n☺',
    number: -1250,
    bool: true,
    nil: null,
    nested: { items: [0, false] },
  });
  assert.equal(Object.getPrototypeOf(parsed.nested), null);
});

test('strict JSON rejects duplicate and prototype-dangerous keys after escape decoding', () => {
  for (const input of [
    '{"same":1,"same":2}',
    '{"same":1,"s\\u0061me":2}',
    '{"__proto__":{}}',
    '{"constr\\u0075ctor":{}}',
    '{"prototype":{}}',
  ]) {
    assert.throws(() => parseStrict(input), StrictJsonError, input);
  }

  assert.equal(({} as { polluted?: boolean }).polluted, undefined);
});

test('strict JSON rejects non-JSON syntax, malformed numbers, trailing content, and excessive depth', () => {
  const invalid = [
    '',
    "{'single':'quotes'}",
    '{"trailing":true,}',
    '[1,]',
    '{"missing" 1}',
    '{"control":"\u0001"}',
    '01',
    '1.',
    '1e',
    '1e309',
    'true false',
  ];
  for (const input of invalid) assert.throws(() => parseStrict(input), StrictJsonError, input);

  const tooDeep = `${'['.repeat(513)}0${']'.repeat(513)}`;
  assert.throws(() => parseStrict(tooDeep), /maximum nesting depth/);

  // The maximum legal nesting depth (512) must still parse: the bound rejects only structures deeper than it.
  const maxDepth = `${'['.repeat(512)}0${']'.repeat(512)}`;
  assert.doesNotThrow(() => parseStrict(maxDepth));
});

test('native-turn predicates cover every turn state without conflating artifact readiness', () => {
  const cases: Array<[NativeTurnState, boolean]> = [
    ['not_started', false],
    ['running', false],
    ['completed', true],
    ['failed', true],
    ['unknown', false],
  ];

  for (const [turn, terminal] of cases) {
    const state: AttemptState = { delivery: 'acknowledged', turn, artifact: 'pending' };
    assert.equal(isTurnTerminal(turn), terminal, `${turn} terminal`);
    assert.equal(isTurnTerminal(state), terminal, `${turn} state terminal`);
  }

  const completedWithoutArtifact: AttemptState = {
    delivery: 'acknowledged',
    turn: 'completed',
    artifact: 'pending',
  };
  assert.equal(isTurnTerminal(completedWithoutArtifact), true);
  assert.equal(isArtifactReady(completedWithoutArtifact), false);
});

test('artifact readiness predicate covers every artifact state independently', () => {
  const cases: Array<[ArtifactState, boolean]> = [
    ['not_expected', false],
    ['pending', false],
    ['ready', true],
    ['unavailable', false],
  ];
  for (const [artifact, ready] of cases) {
    const state: AttemptState = { delivery: 'unknown', turn: 'completed', artifact };
    assert.equal(isArtifactReady(artifact), ready, `${artifact} direct`);
    assert.equal(isArtifactReady(state), ready, `${artifact} in attempt state`);
  }
});

test('exact target equality rejects drift in every surface and resolved-target field', () => {
  const target: ResolvedTarget = {
    targetId: 'target-1',
    surfaceId: 'surface-1',
    key: {
      providerId: 'provider-1',
      accountBindingId: 'account-1',
      nativeModeId: 'mode-1',
      modelId: 'model-1',
      effortId: 'effort-1',
    },
  };

  assert.equal(sameResolvedTarget(target, structuredClone(target)), true);
  assert.equal(sameSurfaceKey(target.key, structuredClone(target.key)), true);
  for (const [field, value] of [
    ['providerId', 'provider-2'],
    ['accountBindingId', 'account-2'],
    ['nativeModeId', 'mode-2'],
    ['modelId', 'model-2'],
    ['effortId', 'effort-2'],
  ] as const) {
    const changed = { ...target.key, [field]: value };
    assert.equal(sameSurfaceKey(target.key, changed), false, field);
    assert.equal(sameResolvedTarget(target, { ...target, key: changed }), false, field);
  }
  assert.equal(sameResolvedTarget(target, { ...target, targetId: 'target-2' }), false);
  assert.equal(sameResolvedTarget(target, { ...target, surfaceId: 'surface-2' }), false);
});

test('canonical SHA-256 helper hashes text and bytes identically', () => {
  assert.equal(sha256('canonical bytes'), sha256(new TextEncoder().encode('canonical bytes')));
});

test('assignment in-flight predicate is true only while native work can still be received', () => {
  const cases: Array<[AssignmentState, boolean]> = [
    ['queued', true],
    ['running', true],
    ['blocked', false],
    ['candidate_ready', false],
    ['partial', false],
    ['needs_review', false],
    ['completed', false],
    ['cancelled', false],
    ['failed', false],
  ];
  for (const [state, inFlight] of cases) {
    assert.equal(isAssignmentInFlight(state), inFlight, state);
  }
});

test('no worker dispatch requires workspace write, and only one with file inputs requires workspace read', () => {
  assert.deepEqual(requiredOperationsForWorkerDispatch([], 'none'), ['attach', 'submit', 'observe', 'collect']);
  assert.deepEqual(requiredOperationsForWorkerDispatch(undefined, 'files'),
    ['attach', 'submit', 'observe', 'collect', 'workspace_read']);
  assert.deepEqual(requiredOperationsForWorkerDispatch(['collect', 'cancel'], 'none'),
    ['attach', 'submit', 'observe', 'collect', 'cancel']);
});
