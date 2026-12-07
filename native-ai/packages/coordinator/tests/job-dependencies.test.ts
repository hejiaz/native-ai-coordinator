import assert from 'node:assert/strict';
import test from 'node:test';

import type { JobRecord } from '@native-ai/shared';
import { waitableTaskJobs } from '../src/routing/job-dependencies.ts';

const job = (overrides: Partial<JobRecord>): JobRecord => ({
  version: 1, jobId: 'job:one', workspaceId: 'workspace:one', ownerInstanceId: 'instance:one',
  executable: '/trusted/tool', args: [], cwd: '/workspace', state: 'running', timeoutMs: 1_000,
  maxOutputBytesPerStream: 1_024, createdAt: '2026-09-19T00:00:00.000Z',
  updatedAt: '2026-09-19T00:00:00.000Z',
  stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false,
  ...overrides,
});

test('task-only and exact-attempt jobs are router-wakeable, but partial bindings are not', () => {
  assert.deepEqual(waitableTaskJobs([
    job({ jobId: 'job:ui', taskId: 'task:one' }),
    job({ jobId: 'job:attempt', taskId: 'task:one', assignmentId: 'assignment:one', attemptId: 'attempt:one' }),
    job({ jobId: 'job:other', taskId: 'task:other', assignmentId: 'assignment:other', attemptId: 'attempt:other' }),
    job({ jobId: 'job:partial', taskId: 'task:one', assignmentId: 'assignment:one' }),
  ], 'task:one'), [
    { dependencyId: 'job:ui', kind: 'job' },
    { dependencyId: 'job:attempt', kind: 'job' },
  ]);
});
