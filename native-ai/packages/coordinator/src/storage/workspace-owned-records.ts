const TASK_IDS = 'SELECT task_id FROM tasks WHERE workspace_id=?';
const ASSIGNMENT_IDS = `SELECT assignment_id FROM assignments WHERE task_id IN (${TASK_IDS})`;
const byTask = `task_id IN (${TASK_IDS})`;
const byWorkspace = 'workspace_id=?';
const ofTask = 'task_id=?';
const TASK_ASSIGNMENT_IDS = 'SELECT assignment_id FROM assignments WHERE task_id=?';
// A surface release names no task: it is its session's (queueSurfaceReleaseSync), and goes with the session. Both
// halves read the one bound workspace id.
const QUEUE_ITEMS = 'task_id IN (SELECT task_id FROM tasks WHERE workspace_id=?1) OR (task_id IS NULL AND ' +
  "kind='release_surface' AND json_extract(payload_json, '$.sessionId') IN " +
  '(SELECT session_id FROM native_sessions WHERE workspace_id=?1))';

/**
 * Every record a workspace owns, children before parents so deleting in this order keeps foreign keys valid.
 * The deletion preview and the delete both iterate this one list, so they cannot disagree. Each `where`
 * binds the workspace id exactly once; each `taskWhere`, on the records one task owns, binds the task id once.
 */
const WORKSPACE_OWNED_RECORDS: ReadonlyArray<{
  name: string; table: string; where: string; taskWhere?: string; orderBy: string;
}> = [
  { name: 'sessionInputs', table: 'session_inputs', where: byTask, taskWhere: ofTask, orderBy: 'input_id' },
  { name: 'usage', table: 'usage_records', where: byTask, taskWhere: ofTask, orderBy: 'usage_id' },
  {
    name: 'outcomes', table: 'outcomes', where: `assignment_id IN (${ASSIGNMENT_IDS})`,
    taskWhere: `assignment_id IN (${TASK_ASSIGNMENT_IDS})`, orderBy: 'outcome_id',
  },
  { name: 'attempts', table: 'attempts', where: byTask, taskWhere: ofTask, orderBy: 'attempt_id' },
  { name: 'approvals', table: 'approvals', where: byTask, taskWhere: ofTask, orderBy: 'approval_id' },
  { name: 'events', table: 'events', where: byTask, taskWhere: ofTask, orderBy: 'event_id' },
  { name: 'queueItems', table: 'queue_items', where: QUEUE_ITEMS, taskWhere: ofTask, orderBy: 'queue_item_id' },
  { name: 'routingRuns', table: 'routing_runs', where: byTask, taskWhere: ofTask, orderBy: 'routing_run_id' },
  { name: 'artifacts', table: 'artifacts', where: byTask, taskWhere: ofTask, orderBy: 'artifact_id' },
  {
    name: 'worktrees', table: 'worktrees', where: byWorkspace,
    taskWhere: `assignment_id IN (${TASK_ASSIGNMENT_IDS})`, orderBy: 'worktree_id',
  },
  { name: 'assignments', table: 'assignments', where: byTask, taskWhere: ofTask, orderBy: 'assignment_id' },
  { name: 'instructions', table: 'instructions', where: byTask, taskWhere: ofTask, orderBy: 'instruction_id' },
  {
    name: 'jobs', table: 'jobs', where: byWorkspace, taskWhere: "json_extract(payload_json, '$.taskId')=?",
    orderBy: 'job_id',
  },
  { name: 'jobTemplates', table: 'job_templates', where: byWorkspace, orderBy: 'template_id' },
  { name: 'tasks', table: 'tasks', where: byWorkspace, taskWhere: ofTask, orderBy: 'task_id' },
  { name: 'grants', table: 'grants', where: byWorkspace, orderBy: 'grant_id' },
  { name: 'sessions', table: 'native_sessions', where: byWorkspace, orderBy: 'session_id' },
  { name: 'workspace', table: 'workspaces', where: byWorkspace, orderBy: 'workspace_id' },
];

/** The records a deletion covers: the whole workspace's, or with a task id only that task's. */
export function deletionScope(taskId?: string) {
  return (taskId === undefined ? WORKSPACE_OWNED_RECORDS : WORKSPACE_OWNED_RECORDS.filter(({ taskWhere }) => taskWhere))
    .map(({ name, table, where, taskWhere, orderBy }) => ({
      name, table, orderBy, where: taskId === undefined ? where : taskWhere!,
    }));
}
