import type { DesktopAppState } from './controller.ts';

export interface CatalogTargetState {
  id: string;
  availability: string;
  availabilityDetail?: string;
}

export interface GroupedProvider {
  key: string;
  id: string;
  accountBindingId: string;
  targets: CatalogTargetState[];
  modes: Array<{
    id: string;
    /** The product name the provider manifest gives the mode. */
    name: string;
    targets: CatalogTargetState[];
    models: Array<{ id: string; targets: CatalogTargetState[]; efforts: CatalogTargetState[] }>;
  }>;
}

type GroupedModels = GroupedProvider['modes'][number]['models'];
interface MutableMode { name: string; targets: CatalogTargetState[]; models: GroupedModels }
interface MutableProvider {
  id: string;
  accountBindingId: string;
  targets: CatalogTargetState[];
  modes: Map<string, MutableMode>;
}

export function groupPolicyTargets(
  targets: NonNullable<DesktopAppState['connections']>['targets'],
): GroupedProvider[] {
  const providers = new Map<string, MutableProvider>();
  for (const target of targets) {
    const { providerId, accountBindingId, nativeModeId, modelId, effortId, displayName } = target.identity;
    const key = `${providerId}\0${accountBindingId}`;
    const targetState: CatalogTargetState = {
      id: effortId,
      availability: target.availability,
      ...(target.availabilityDetail ? { availabilityDetail: target.availabilityDetail } : {}),
    };
    const provider: MutableProvider = providers.get(key) ?? {
      id: providerId, accountBindingId, targets: [], modes: new Map(),
    };
    providers.set(key, provider);
    provider.targets.push(targetState);
    const mode: MutableMode = provider.modes.get(nativeModeId) ?? { name: displayName, targets: [], models: [] };
    provider.modes.set(nativeModeId, mode);
    mode.targets.push(targetState);
    const model = mode.models.find(({ id }) => id === modelId);
    if (model) {
      model.targets.push(targetState);
      if (!model.efforts.some(({ id }) => id === effortId)) model.efforts.push(targetState);
    } else {
      mode.models.push({ id: modelId, efforts: [targetState], targets: [targetState] });
    }
  }
  return [...providers].map(([key, { id, accountBindingId, targets: providerTargets, modes }]) => ({
    key, id, accountBindingId, targets: providerTargets,
    modes: [...modes].map(([modeId, mode]) => ({ id: modeId, ...mode })),
  }));
}
