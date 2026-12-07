import { requiredFileName, sessionName, type RouterInput } from '@native-ai/routing';
import type { ArtifactRef, TaskConstraints } from '@native-ai/shared';

/**
 * Compact, non-authoritative rendering of current task constraints for the native router. A required file is named as
 * the brief names it, by its path among the task's `artifacts`, and a session by its name among the task's `steps`.
 */
export function routingConstraintSummaries(
  constraints: TaskConstraints | undefined, artifacts: readonly ArtifactRef[], steps: RouterInput['steps'],
): string[] {
  if (!constraints) return [];
  const session = (sessionId: string) => sessionName(steps, sessionId).name;
  return [
    ...(constraints.requiredOps ?? []).map((operation) => `required operation: ${operation}`),
    ...summaries('pinned provider', constraints.pinProviders),
    ...summaries('pinned surface', constraints.pinSurfaces),
    ...summaries('pinned model', constraints.pinModels),
    ...summaries('pinned effort', constraints.pinEfforts),
    ...summaries('pinned exact session', constraints.pinSessionIds?.map(session)),
    ...summaries('excluded replaced session', constraints.excludeSessionIds?.map(session)),
    ...summaries('required file', constraints.requiredArtifactIds?.map((required) =>
      requiredFileName(artifacts, required))),
  ];
}

function summaries(label: string, values: readonly string[] | undefined): string[] {
  return (values ?? []).map((value) => `${label}: ${value}`);
}
