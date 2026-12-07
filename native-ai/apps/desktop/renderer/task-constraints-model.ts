import type { NativeOperation, TaskConstraints } from '@native-ai/shared';

export interface TaskConstraintDraft {
  providerId: string;
  modeId: string;
  modelId: string;
  effortId: string;
  sessionId: string;
  requiredOps: NativeOperation[];
  requiredArtifactIds: string[];
}

export const emptyTaskConstraintDraft = (): TaskConstraintDraft => ({
  providerId: '', modeId: '', modelId: '', effortId: '', sessionId: '', requiredOps: [], requiredArtifactIds: [],
});

export function taskConstraintsFromDraft(draft: TaskConstraintDraft): TaskConstraints | undefined {
  const constraints: TaskConstraints = {
    ...(draft.providerId ? { pinProviders: [draft.providerId] } : {}),
    ...(draft.modeId ? { pinSurfaces: [draft.modeId] } : {}),
    ...(draft.modelId ? { pinModels: [draft.modelId] } : {}),
    ...(draft.effortId ? { pinEfforts: [draft.effortId] } : {}),
    ...(draft.sessionId ? { pinSessionIds: [draft.sessionId] } : {}),
    ...(draft.requiredOps.length ? { requiredOps: [...draft.requiredOps] } : {}),
    ...(draft.requiredArtifactIds.length ? { requiredArtifactIds: [...draft.requiredArtifactIds] } : {}),
  };
  return Object.keys(constraints).length > 0 ? constraints : undefined;
}

/** The hard-pin hierarchy, broadest first, with the target field each pin selects. */
const PIN_FIELDS = [
  ['providerId', 'providerId'], ['modeId', 'nativeModeId'], ['modelId', 'modelId'], ['effortId', 'effortId'],
] as const;
export type PinKey = typeof PIN_FIELDS[number][0];
export interface PinTarget { providerId: string; nativeModeId: string; modelId: string; effortId: string }

/** Sets one hard pin and clears every narrower pin, which the new value may no longer offer. */
export function withPin(draft: TaskConstraintDraft, key: PinKey, value: string): TaskConstraintDraft {
  const index = PIN_FIELDS.findIndex(([pin]) => pin === key);
  return { ...draft, ...Object.fromEntries(PIN_FIELDS.slice(index + 1).map(([pin]) => [pin, ''])), [key]: value };
}

/**
 * The values each hard pin offers, narrowed by the broader pins, and the draft with every pin no longer offered
 * dropped. A dropped pin is shown as Auto, so it must neither narrow the narrower lists nor reach the task.
 */
export function offeredPins(targets: readonly PinTarget[], draft: TaskConstraintDraft): {
  options: Record<PinKey, string[]>;
  draft: TaskConstraintDraft;
} {
  let matching = targets;
  let effective = draft;
  const options = {} as Record<PinKey, string[]>;
  for (const [pin, field] of PIN_FIELDS) {
    options[pin] = [...new Set(matching.map((target) => target[field]))].sort();
    if (options[pin].includes(effective[pin])) matching = matching.filter((target) => target[field] === effective[pin]);
    else effective = { ...effective, [pin]: '' };
  }
  return { options, draft: effective };
}
