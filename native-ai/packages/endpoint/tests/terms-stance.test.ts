import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PROVIDER_MANIFEST,
  manifestTermsDisclosures,
  type SurfaceManifest,
  type TermsStanceLabel,
} from '../src/index.ts';
import { assertValidManifest } from './manifest-check.ts';

// Per-route `termsStance` is honest ONE-TIME DISCLOSURE (owned by the provider manifest),
// where a provider's silence is disclosed as ambiguous, never consent. It records, for a single account-holder
// automating their OWN paid subscription for noncommercial use, how each route stands against first-party
// terms. It is disclosure metadata only: it must never gate eligibility, routing, or endpoint open.

const STANCE_LABELS = new Set<TermsStanceLabel>(['compatible', 'ambiguous', 'incompatible']);

function everySurface(): Array<{ providerId: string; nativeModeId: string; surface: SurfaceManifest }> {
  return Object.values(PROVIDER_MANIFEST).flatMap((provider) =>
    Object.entries(provider.surfaces).map(([nativeModeId, surface]) => ({
      providerId: provider.providerId,
      nativeModeId,
      surface,
    })),
  );
}

test('every native surface declares a well-formed, honest terms stance', () => {
  for (const { providerId, nativeModeId, surface } of everySurface()) {
    const id = `${providerId}/${nativeModeId}`;
    const stance = surface.termsStance;
    assert.ok(stance, `${id} declares a terms stance`);
    assert.ok(STANCE_LABELS.has(stance.label), `${id} stance label is a known enum: ${stance.label}`);
    assert.ok(stance.clauseRef.trim().length > 0, `${id} cites a clause reference`);
    assert.ok(stance.personalUseRationale.trim().length > 0, `${id} records a personal-use rationale`);
    // Honesty invariant: only a route with affirmative first-party language may claim `compatible`, and it
    // must carry that documented permission; conversely no non-compatible route may imply one exists.
    if (stance.label === 'compatible') {
      assert.ok(
        stance.documentedPermission && stance.documentedPermission.trim().length > 0,
        `${id} compatible stance carries a documented permission`,
      );
    } else {
      assert.equal(
        stance.documentedPermission,
        undefined,
        `${id} non-compatible stance does not imply a documented permission`,
      );
    }
  }
});

test('the highest-tension consumer surfaces are disclosed incompatible against their exact clause', () => {
  const cowork = PROVIDER_MANIFEST.anthropic?.surfaces.cowork?.termsStance;
  assert.ok(cowork, 'anthropic/cowork declares a stance');
  assert.equal(cowork.label, 'incompatible');
  assert.match(cowork.clauseRef, /Anthropic Consumer Terms/);
  assert.match(cowork.personalUseRationale, /highest-tension/i);

  const work = PROVIDER_MANIFEST.openai?.surfaces.work?.termsStance;
  assert.ok(work, 'openai/work declares a stance');
  assert.equal(work.label, 'incompatible');
  assert.match(work.clauseRef, /OpenAI Terms of Use/);
});

test('only the affirmative-permission official-client routes are marked compatible', () => {
  const compatible = everySurface()
    .filter(({ surface }) => surface.termsStance.label === 'compatible')
    .map(({ providerId, nativeModeId }) => `${providerId}/${nativeModeId}`)
    .sort();
  assert.deepEqual(compatible, ['anthropic/coding_agent', 'xai/build']);
  assert.match(PROVIDER_MANIFEST.anthropic!.surfaces.coding_agent!.termsStance.clauseRef, /Claude Code legal/);
  assert.match(PROVIDER_MANIFEST.xai!.surfaces.build!.termsStance.clauseRef, /Grok Build/);
});

test('a silent surface is disclosed ambiguous, never as consent', () => {
  // Silence is always ambiguous, never consent. Gemini's terms are silent on third-party UI control.
  const stance = PROVIDER_MANIFEST.google?.surfaces.chat?.termsStance;
  assert.ok(stance, 'google/chat declares a stance');
  assert.equal(stance.label, 'ambiguous');
  assert.match(stance.clauseRef, /silent/);
});

test('GLM web chat is disclosed incompatible under the Z.ai terms that bar third-party software', () => {
  for (const nativeModeId of ['chat']) {
    const stance = PROVIDER_MANIFEST.zhipu?.surfaces[nativeModeId]?.termsStance;
    assert.ok(stance, `zhipu/${nativeModeId} declares a stance`);
    assert.equal(stance.label, 'incompatible');
    assert.match(stance.clauseRef, /Z\.ai Terms of Service/);
  }
});

test('the Kimi routes cite the documents in force: the kimi.ai Terms of Service and the Kimi Code guidelines', () => {
  // The Kimi Terms of Service (effective 2026-11-05) bar bots, scripts and automated workflows without written
  // authorization. The Kimi Code Community Guidelines keep subscriptions to personal interactive use and name
  // non-interactive automation as beyond it, so a client driven by another program is not left as unresolved.
  const chat = PROVIDER_MANIFEST.moonshot?.surfaces.chat?.termsStance;
  assert.ok(chat, 'moonshot/chat declares a stance');
  assert.equal(chat.label, 'incompatible');
  assert.match(chat.clauseRef, /Kimi Terms of Service \(effective 2026-11-05\)/);
  assert.match(chat.personalUseRationale, /automated workflows/);

  const code = PROVIDER_MANIFEST.moonshot?.surfaces.coding_agent?.termsStance;
  assert.ok(code, 'moonshot/coding_agent declares a stance');
  assert.equal(code.label, 'incompatible');
  assert.match(code.clauseRef, /Kimi Code Community Guidelines/);
  assert.match(code.personalUseRationale, /interactive use/);
});

test('the kimi.com candidate cites kimi.com\'s own user agreement, which bars automated tools', () => {
  // The kimi.ai Terms of Service send users in mainland China to kimi.com and its own terms. The kimi.com user
  // agreement (effective 2026-11-12, section 4) bars automated scripts, programs and tools that simulate a person's
  // operation to use the service automatically or in bulk.
  const stance = PROVIDER_MANIFEST.moonshot_com?.surfaces.chat?.termsStance;
  assert.ok(stance, 'moonshot_com/chat declares a stance');
  assert.equal(stance.label, 'incompatible');
  assert.match(stance.clauseRef, /kimi\.com user agreement \(effective 2026-11-12\)/);
  assert.doesNotMatch(stance.clauseRef, /Terms of Service/);
  assert.match(stance.personalUseRationale, /automated scripts, programs and tools/);
  assert.doesNotMatch(stance.personalUseRationale, /silent/);
});

test('the terms disclosure projection exposes every surface for the operator UI and docs', () => {
  const disclosures = manifestTermsDisclosures();
  assert.equal(disclosures.length, everySurface().length);
  // Sorted, one per surface, and carrying documented permission exactly for compatible routes.
  for (const disclosure of disclosures) {
    assert.ok(STANCE_LABELS.has(disclosure.label));
    assert.equal(
      'documentedPermission' in disclosure,
      disclosure.label === 'compatible',
      `${disclosure.providerId}/${disclosure.nativeModeId} documented-permission presence tracks compatibility`,
    );
  }
  const claudeCode = disclosures.find((d) => d.providerId === 'anthropic' && d.nativeModeId === 'coding_agent');
  assert.equal(claudeCode?.label, 'compatible');
  assert.match(claudeCode!.documentedPermission!, /sign-in/i);
});

test('the manifest check refuses a surface that omits its terms stance', () => {
  assert.throws(() => assertValidManifest({
    fictional: {
      providerId: 'fictional',
      surfaces: {
        chat: {
          family: 'unsupported', kind: 'chat', capacityPoolId: 'pool-1', quotaPoolId: 'pool-1',
          accountGroup: { id: 'account', label: 'First' }, label: 'First', displayName: 'First',
          unsupportedReason: 'not implemented',
          // termsStance deliberately omitted — the manifest must refuse an undisclosed surface.
        } as unknown as SurfaceManifest,
      },
    },
  }), /terms stance/i);
});

test('the manifest check refuses a compatible stance with no documented permission', () => {
  assert.throws(() => assertValidManifest({
    fictional: {
      providerId: 'fictional',
      surfaces: {
        chat: {
          family: 'unsupported', kind: 'chat', capacityPoolId: 'pool-1', quotaPoolId: 'pool-1',
          accountGroup: { id: 'account', label: 'First' }, label: 'First', displayName: 'First',
          unsupportedReason: 'not implemented',
          termsStance: { label: 'compatible', clauseRef: 'Fictional Terms', personalUseRationale: 'own account' },
        } as unknown as SurfaceManifest,
      },
    },
  }), /documented permission/i);
});

test('the manifest check refuses a non-compatible stance that claims a documented permission', () => {
  assert.throws(() => assertValidManifest({
    fictional: {
      providerId: 'fictional',
      surfaces: {
        chat: {
          family: 'unsupported', kind: 'chat', capacityPoolId: 'pool-1', quotaPoolId: 'pool-1',
          accountGroup: { id: 'account', label: 'First' }, label: 'First', displayName: 'First',
          unsupportedReason: 'not implemented',
          termsStance: {
            label: 'ambiguous', clauseRef: 'Fictional Terms', personalUseRationale: 'own account',
            documentedPermission: 'overclaimed',
          },
        } as unknown as SurfaceManifest,
      },
    },
  }), /documented permission/i);
});
