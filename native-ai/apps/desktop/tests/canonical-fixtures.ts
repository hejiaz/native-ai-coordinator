import { createDefaultPolicy, taskPlanningPreferencesFromPolicy } from '@native-ai/policy';
import { AGENT_FOLDER_ROOT } from '@native-ai/shared';
import { manifestAccountGroup } from '@native-ai/endpoint/manifest';
import type { ProductionProviders } from '../main/providers/endpoint-runtime.ts';
import type { SeatIdentity } from '../shared/contracts.ts';
import type { PrivateRoots } from '../main/security/redacted-message.ts';

/** A home folder and Electron's data folder in it, for a scrub whose test reads no path in either. */
export const TEST_ROOTS: PrivateRoots = {
  home: '/Users/owner', userData: '/Users/owner/Library/Application Support/Native AI Coordinator',
};

export function taskAuthority(maxNativeTurns: number) {
  const planningPreferences = taskPlanningPreferencesFromPolicy(createDefaultPolicy());
  planningPreferences.maxNativeTurns = maxNativeTurns;
  return {
    controlRevision: 1,
    agentFolder: AGENT_FOLDER_ROOT,
    planningPreferences,
    planningPreferenceRevision: 1,
  };
}

export function assignmentAuthority(suffix: string) {
  return {

    planning: { decisionId: `decision:${suffix}`, actionId: `action:${suffix}` },
  };
}

type TargetFields = Pick<SeatIdentity, 'targetId' | 'providerId' | 'accountBindingId' | 'nativeModeId' | 'modelId' |
  'effortId'>;

/** A target's seat identity as main builds one nothing observed, named `providerId nativeModeId` unless given. */
export function seatIdentity(fields: TargetFields & Partial<SeatIdentity>): SeatIdentity {
  return {
    accountGroup: manifestAccountGroup(fields.providerId, fields.nativeModeId),
    displayName: `${fields.providerId} ${fields.nativeModeId}`, observedModel: null, observedEffort: null, ...fields,
  };
}

/** Production providers for a desktop runtime under test; whatever a test does not give refuses as unavailable. */
export function testProviders(given: Partial<ProductionProviders> = {}): () => ProductionProviders {
  return () => ({
    endpointResolver: {
      resolve: async () => ({ status: 'unknown', operation: 'open', detail: 'no native provider in this test' }),
    },
    accountObserver: { observe: async () => { throw new Error('no account owner answers in this test'); } },
    connectOfficialClient: async () => { throw new Error('no official client in this test'); },
    identifyBrowserAccounts: async () => { throw new Error('no browser in this test'); },
    ...given,
  });
}
