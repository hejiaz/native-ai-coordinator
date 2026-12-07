import type { ApprovalSummary, ReadResults } from '../../shared/contracts.ts';
import { taskGroups, type RailRow } from '../rail-model.ts';
import { attentionLine } from '../state-line-model.ts';

type Bootstrap = ReadResults['bootstrap'];

export interface PhoneRow extends RailRow {
  /** What it waits on its owner for, on its second line. */
  needs?: string;
  /** Shown only when the desktop has more than one workspace. */
  workspaceName?: string;
}

export interface PhoneGroups {
  needs: PhoneRow[];
  working: PhoneRow[];
  finished: PhoneRow[];
}

/**
 * The phone's task list, grouped as the rail groups a workspace: it has no workspace picker, so it lists every
 * workspace's tasks, each that waits on its owner saying what; choosing one moves the remote controller to that
 * task's workspace, which is where New task then creates work.
 */
export function phoneGroups(bootstrap: Bootstrap | undefined, approvals: readonly ApprovalSummary[]): PhoneGroups {
  if (!bootstrap) return { needs: [], working: [], finished: [] };
  const labelled = bootstrap.workspaces.length > 1;
  const summaries = new Map(bootstrap.tasks.map((task) => [task.taskId, task]));
  const groups = taskGroups(bootstrap.tasks);
  // What a task needs says more than its state, so a row that needs you shows no word beside it.
  const row = ({ word, ...rail }: RailRow): PhoneRow => {
    const summary = summaries.get(rail.taskId)!;
    const needs = attentionLine(summary, approvals);
    return {
      ...rail, ...needs ? { needs } : word ? { word } : {},
      ...labelled ? { workspaceName: workspaceName(bootstrap, summary.workspaceId) } : {},
    };
  };
  return { needs: groups.needs.map(row), working: groups.working.map(row), finished: groups.finished.map(row) };
}

/** The phone's header: the one workspace by name, or the app's name across several. */
export function phoneTitle(bootstrap: Bootstrap | undefined): string | undefined {
  const [only, ...others] = bootstrap?.workspaces ?? [];
  return only && others.length === 0 ? only.displayName : undefined;
}

/** The workspace a new task started from the phone lands in. */
export function remoteWorkspaceName(bootstrap: Bootstrap | undefined): string | undefined {
  return bootstrap?.workspaceId ? workspaceName(bootstrap, bootstrap.workspaceId) : undefined;
}

function workspaceName(bootstrap: Bootstrap, workspaceId: string): string {
  return bootstrap.workspaces.find((workspace) => workspace.workspaceId === workspaceId)?.displayName ?? workspaceId;
}
