import type { JobRecord } from '@native-ai/shared';
import type { WaitableDependency } from '@native-ai/routing';

/** Task-bound jobs are waitable; terminal persistence wakes that exact task. */
export function waitableTaskJobs(jobs: readonly JobRecord[], taskId: string): WaitableDependency[] {
  return jobs.flatMap((job) => job.taskId === taskId &&
      ((job.assignmentId && job.attemptId) || (!job.assignmentId && !job.attemptId)) &&
      ['starting', 'running', 'cancelling'].includes(job.state)
    ? [{ dependencyId: job.jobId, kind: 'job' as const }]
    : []);
}
