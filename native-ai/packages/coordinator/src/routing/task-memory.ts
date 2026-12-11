// A task's memory: the user's instructions, which their records own, and the planner's plan, which its latest decision
// carried out that carries one owns. task.md and plan.md in the task's folder render them, and nothing reads them back.

import { lstat, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { isPlannerDecision, isPlanStale, type PlannerDecision, type PlannerPlan } from '@native-ai/routing';
import {
  atomicWrite, canonicalDirectory, datedInstructions, folderTopText, MODEL_PROFILES_PATH, recordWorkspaceFile,
  resolveContained, TASK_MEMORY_FILES,
  type InstructionRecord, type ReadyFileArtifactRef, type TaskRecord,
} from '@native-ai/shared';
import { ensureAppFolder, taskFolder } from '@native-ai/workspace';

import type { CoordinatorDatabase } from '../database.ts';
import type { RoutingRunRecord } from '../storage/contracts.ts';

/** Whether the coordinator refused the decision, or the step of a decision, a routing run was to carry out. */
export function wasRefused({ payload }: RoutingRunRecord): boolean {
  return 'rejected' in payload;
}

/** Whether a routing run carried out its decision, or its release of deferred steps: it completed, unrefused. */
export function wasCarriedOut(run: RoutingRunRecord): boolean {
  return run.state === 'completed' && !wasRefused(run);
}

/**
 * The planner's decision a routing run carried out, if it carried one out. A refused decision was never acted on: it is
 * no decision of the planner's anywhere it is read.
 */
export function carriedOutDecision(run: RoutingRunRecord): PlannerDecision | undefined {
  return wasCarriedOut(run) && isPlannerDecision(run.payload.decision) ? run.payload.decision : undefined;
}

/**
 * The planner's plan: what the latest decision carried out that carries one wrote, with the instruction revision its run
 * was routed under.
 */
export function latestPlan(runs: readonly RoutingRunRecord[]): PlannerPlan | undefined {
  for (const run of [...runs].reverse()) {
    const plan = carriedOutDecision(run)?.plan;
    if (plan) return { text: plan, instructionRevision: run.inputRevision };
  }
  return undefined;
}

/**
 * Writes task.md, every instruction verbatim with its day (datedInstructions), which a step is handed when the planner
 * names it, and plan.md, once
 * there is a plan, into the task's folder, inside the app folder that ignores itself. Each is written only when its
 * bytes changed, by replacing the file, never through a link at its path; a working folder that is not there is not
 * made.
 */
export async function writeTaskMemory(
  workingFolder: string,
  task: Pick<TaskRecord, 'taskId' | 'createdAt'>,
  instructions: readonly InstructionRecord[],
  plan: PlannerPlan | undefined,
): Promise<void> {
  const { folder } = await taskMemoryFolder(workingFolder, task);
  await writeChanged(join(folder, TASK_MEMORY_FILES.instructions), [
    '# Task',
    '',
    "Native AI Coordinator writes this file from the task's records whenever they change; an edit here is overwritten.",
    '',
    datedInstructions("The user's instructions", instructions),
    '',
  ].join('\n'));
  if (!plan) return;
  const latest = Math.max(...instructions.map(({ revision }) => revision));
  await writeChanged(join(folder, TASK_MEMORY_FILES.plan), [
    '# Plan',
    '',
    "Native AI Coordinator writes this file from the planner's latest decision that carried a plan; an edit here is " +
      `overwritten. Read it for orientation only. Written for instruction ${plan.instructionRevision}.`,
    ...isPlanStale(plan, latest)
      ? [`STALE: instruction ${latest} came after it, and the planner has not written its plan again since.`]
      : [],
    '',
    plan.text,
    '',
  ].join('\n'));
}

/**
 * Writes the model profiles a planner turn carries (`modelProfiles`) as the working folder's one profile file, shared by
 * every task planned in it, as writeTaskMemory writes its files, and records the file for `task` at the bytes it holds,
 * so a turn whose profiles are unchanged carries the same file.
 */
export async function writeModelProfiles(
  workingFolder: string, task: Pick<TaskRecord, 'taskId' | 'workspaceId'>, text: string,
): Promise<ReadyFileArtifactRef> {
  const root = await canonicalDirectory(workingFolder, 'working folder');
  await ensureAppFolder(root);
  await writeChanged(await containedFilePath(root, MODEL_PROFILES_PATH, 'model profiles'), text);
  return recordWorkspaceFile(root, task.workspaceId, task.taskId, MODEL_PROFILES_PATH);
}

/**
 * Writes the task's folder list at `listPath` (in the task's folder, where planning names it), what the folder holds at
 * its top, and records it for `task` at the bytes it holds, so a turn over an unchanged folder carries the same file.
 */
export async function writeFolderList(
  workingFolder: string, task: Pick<TaskRecord, 'taskId' | 'workspaceId'>, listPath: string,
): Promise<ReadyFileArtifactRef> {
  const root = await canonicalDirectory(workingFolder, 'working folder');
  await ensureAppFolder(root);
  await writeChanged(await containedFilePath(root, listPath, 'folder list'), await folderTopText(root));
  return recordWorkspaceFile(root, task.workspaceId, task.taskId, listPath);
}

/**
 * Where the app's file `relativePath` goes in `root`: its folder resolved inside `root`, never through a link out of it,
 * and the file's own name, so writeChanged replaces a link there rather than writing through it.
 */
async function containedFilePath(root: string, relativePath: string, label: string): Promise<string> {
  const folder = await resolveContained(root, dirname(relativePath));
  if (!folder) throw new Error(`${label}: a link leads out of the working folder`);
  return join(folder, basename(relativePath));
}

/** The task's folder in `workingFolder`, inside the app folder, never through a link out of it. */
async function taskMemoryFolder(
  workingFolder: string, task: Pick<TaskRecord, 'taskId' | 'createdAt'>,
): Promise<{ root: string; folder: string }> {
  const root = await canonicalDirectory(workingFolder, 'working folder');
  await ensureAppFolder(root);
  const folder = await resolveContained(root, taskFolder(task));
  if (!folder) throw new Error('task folder: a link leads out of the working folder');
  return { root, folder };
}

/**
 * Writes the task's memory as its records hold it now, every instruction and the latest plan, into the task's folder of
 * `workingFolder`: the main checkout each route begins from, or the checkout a worker turn runs in.
 */
export async function writeTaskMemoryFromRecords(
  database: Pick<CoordinatorDatabase, 'listInstructions' | 'listRoutingRuns'>,
  task: Pick<TaskRecord, 'taskId' | 'createdAt'>,
  workingFolder: string,
): Promise<void> {
  const [instructions, runs] = await Promise.all([
    database.listInstructions(task.taskId), database.listRoutingRuns(task.taskId),
  ]);
  await writeTaskMemory(workingFolder, task, instructions, latestPlan(runs));
}

async function writeChanged(path: string, text: string): Promise<void> {
  const current = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (current?.isFile() && await readFile(path, 'utf8') === text) return;
  await atomicWrite(path, text);
}
