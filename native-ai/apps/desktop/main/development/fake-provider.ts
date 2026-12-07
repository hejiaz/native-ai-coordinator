import { randomUUID } from 'node:crypto';

import { everyOperation } from '@native-ai/shared';
import type { NativeOperation, OperationCapability } from '@native-ai/shared';
import { turnStartedAtMs, type RecordedTurn } from '@native-ai/endpoint/sdk';
import type { CatalogEntry, DerivedTarget } from '@native-ai/policy';
import { createDefaultPolicy } from '@native-ai/policy/policy';

import { FAKE_DEVELOPMENT_KEY, FAKE_DEVELOPMENT_TARGET, FAKE_PROVIDER_LABEL } from './fake-provider-gate.ts';

const { providerId, accountBindingId, nativeModeId, modelId, effortId } = FAKE_DEVELOPMENT_KEY;

const FAKE_SUPPORTED_OPERATIONS = new Set<NativeOperation>([
  'create', 'attach', 'activate_idle_turn', 'submit', 'observe', 'collect', 'workspace_read', 'workspace_write', 'cancel',
  'reopen_closed_session',
]);

export function fakeDevelopmentPolicy() {
  const defaults = createDefaultPolicy();
  return {
    ...defaults,
    providers: {
      [providerId]: { accounts: { [accountBindingId]: {
        enabled: true,
        modes: { [nativeModeId]: { enabled: true, models: { [modelId]: {
          enabled: true, efforts: { [effortId]: true },
        } } } },
      } } },
    },
    router: { planner: { providerId, accountBindingId, nativeModeId, modelId, effortId }, reuse_session: true },
  };
}

/** The one target the fake provider offers, always available. */
export function fakeDevelopmentTargets(now = new Date()): DerivedTarget[] {
  return [{ entry: fakeDevelopmentEntry(now.toISOString()) }];
}

function fakeDevelopmentEntry(observedAt: string): CatalogEntry {
  return {
    surfaceId: FAKE_DEVELOPMENT_TARGET.surfaceId,
    providerId,
    accountBindingId,
    nativeModeId,
    modelId,
    effortIds: [effortId],
    operations: fakeOperationCapabilities(),
    // It writes its output into the folder itself, and it plans.
    liveWorkspace: true,
    planner: true,
    source: 'maintainer_experiment',
    confidence: 'high',
    timestamp: observedAt,
  };
}

/** Synthetic native endpoint used only after the immutable development-build gate is satisfied. */
export class FakeDevelopmentAdapter {
  readonly target = FAKE_DEVELOPMENT_TARGET;
  readonly transportId = 'fake-development-transport';
  readonly capacityPoolId = 'fake-development-capacity';
  private locator = `fake-development-session:${randomUUID()}`;

  capabilities() {
    return { operations: Object.freeze(fakeOperationCapabilities()) };
  }

  async identify() {
    return {
      observed: {
        accountAlias: FAKE_PROVIDER_LABEL,
        nativeModeId: this.target.key.nativeModeId,
        modelId: this.target.key.modelId,
        effortId: this.target.key.effortId,
      },
      nativeLocator: this.locator,
      nativeVersion: 'desktop-fake-v1',
      evidence: 'control_observed' as const,
    };
  }

  async create() { return { locator: this.locator }; }

  async attach(locator: string) {
    if (!locator.startsWith('fake-development-session:')) throw new Error('fake session identity mismatch');
    this.locator = locator;
  }

  async submit(_locator: string, { request }: RecordedTurn) {
    const startedAt = Date.now();
    return {
      attemptId: request.attemptId,
      state: { delivery: 'acknowledged' as const, turn: 'completed' as const, artifact: 'pending' as const },
      attemptStartedAtMs: startedAt,
    };
  }

  async observe(_locator: string, attempt: RecordedTurn) {
    return {
      attemptId: attempt.attemptId,
      state: {
        delivery: 'acknowledged' as const,
        turn: 'completed' as const,
        artifact: 'pending' as const,
      },
      attemptStartedAtMs: turnStartedAtMs(attempt),
    };
  }

  async collect(_locator: string, attempt: RecordedTurn) {
    if (attempt.request.requestKind === 'router') {
      // This development script sends one worker, then finishes once its brief reports that step. Every turn carries
      // the model profiles, so a carried file is no sign of a step. Its step names the first choice its reply schema
      // offers, as a client held to that schema does.
      const finished = /\n- step-\d+, /.test(attempt.request.objective);
      return {
        provenance: 'native_write' as const,
        reply: JSON.stringify(finished ? { kind: 'finish' } : {
          kind: 'send',
          steps: [{
            to: firstChoice(attempt.request.replySchema),
            instruction: 'Produce the explicitly labeled fake development result.',
          }],
        }),
      };
    }
    return {
      provenance: 'native_export_to_local' as const,
      reply: `${FAKE_PROVIDER_LABEL}\n\n${attempt.request.objective}\n`,
    };
  }

  async cancel() { return { status: 'acknowledged' as const, detail: 'Fake development turn cancelled.' }; }

  async reopen(locator: string) { return { status: 'supported' as const, value: await this.attach(locator) }; }
}

/** The first name a planner turn's reply schema lets a step's `to` give. */
function firstChoice(schema: Record<string, unknown> | undefined): string | undefined {
  const { steps } = (schema?.properties ?? {}) as {
    steps?: { anyOf?: Array<{ items?: { properties?: { to?: { enum?: string[] } } } }> };
  };
  return steps?.anyOf?.[0]?.items?.properties?.to?.enum?.[0];
}

function fakeOperationCapabilities(): Record<NativeOperation, OperationCapability> {
  return everyOperation((operation) => ({
    support: FAKE_SUPPORTED_OPERATIONS.has(operation) ? 'supported' : 'unknown',
    evidence: 'maintainer_experiment',
    testedVersion: 'desktop-fake-v1',
    limitations: 'Synthetic offline development behavior only.',
  }));
}
