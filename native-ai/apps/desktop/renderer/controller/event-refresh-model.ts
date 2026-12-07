import type { AnyDesktopEventEnvelope } from '../../shared/contracts.ts';
import type { DesktopAppController, EventRefreshScheduler, RefreshPlan } from './types.ts';

/**
 * A content-free wake-up provokes an authoritative read; this decides how wide that read is.
 *
 * Routes a wake-up to the narrowest read that still stays correct. Task-, session-, and
 * file-scoped changes for the task in view — and the local jobs that render inside it — need only
 * the task bundle. Everything else (bootstrap, policy, a completed desktop command, a change to a
 * task that is not selected, a global change that names no task, or no task selected at all) falls
 * back to the full snapshot.
 */
export function refreshPlanForEvent(
  event: AnyDesktopEventEnvelope,
  selectedTaskId: string | undefined,
): RefreshPlan {
  if (!selectedTaskId) return 'full';
  switch (event.event) {
    case 'state_changed': {
      const { scope, entityId } = event.payload;
      if (scope !== 'task' && scope !== 'sessions' && scope !== 'files') return 'full';
      // Narrow only when the change explicitly names the task in view. An unnamed change is not
      // task-specific: the coordinator maps every non-workspace event to scope:'task' and omits
      // entityId for global observations (subscription resources, session lifecycle) whose panes
      // live outside the task bundle, so an absent entityId must fall back to the full read.
      return entityId === selectedTaskId ? 'task' : 'full';
    }
    case 'job_changed':
      // Local jobs render inside the selected task view; re-reading its bundle reflects them.
      return 'task';
    default:
      return 'full';
  }
}

/**
 * Coalesces native wake-ups and preserves one refresh requested while a renderer operation is busy. Its reads are
 * the controller's quiet reread, so a wake-up neither clears the error or notice the owner's last operation left
 * nor turns busy.
 * Each wake-up is routed by scope to the narrowest authoritative read that stays correct; when
 * multiple wake-ups coalesce, the widest pending plan wins so nothing is under-refreshed. A
 * re-delivered cursor is ignored unless it widens the plan already handled for that cursor.
 */
export function createEventRefreshScheduler(controller: DesktopAppController): EventRefreshScheduler {
  let pending: RefreshPlan | undefined;
  let running = false;
  let disposed = false;
  let lastCursor = -1;
  let lastPlan: RefreshPlan | undefined;
  const run = async (): Promise<void> => {
    if (disposed || running || !pending || controller.getState().busy) return;
    const plan = pending;
    running = true;
    pending = undefined;
    try {
      await controller.reread(plan);
    } catch { /* a wake-up's read is no owner operation: one that fails leaves the screen to the next wake-up */ }
    finally {
      running = false;
      if (pending) void run();
    }
  };
  const unsubscribe = controller.subscribe(() => {
    if (pending && !running && !controller.getState().busy) void run();
  });
  return {
    request: (event) => {
      if (event.cursor < lastCursor) return;
      const plan = refreshPlanForEvent(event, controller.getState().task?.taskId);
      // The change cursor is not unique per event: an emit can fire between durable writes, so
      // two distinct wake-ups may share one cursor. A re-delivered cursor is ignored only when
      // it adds nothing — i.e. it does not widen the plan already handled for that cursor.
      if (event.cursor === lastCursor && !(plan === 'full' && lastPlan !== 'full')) return;
      lastCursor = event.cursor;
      lastPlan = plan;
      pending = pending === 'full' || plan === 'full' ? 'full' : plan;
      void run();
    },
    dispose: () => { disposed = true; unsubscribe(); },
  };
}
