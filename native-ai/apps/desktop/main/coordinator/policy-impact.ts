import { policyPermits, type UserPolicy } from '@native-ai/policy';
import { isTurnTerminal } from '@native-ai/shared';
import type { CoordinatorDatabase } from '@native-ai/coordinator';

export async function policyImpact(policy: UserPolicy, database: CoordinatorDatabase): Promise<{
  affectedQueuedAttemptIds: string[];
  affectedActiveSessionIds: string[];
}> {
  const [attempts, sessions] = await Promise.all([database.listAttempts(), database.listSessions()]);
  const targetOf = new Map(sessions.map(({ sessionId, requested }) => [sessionId, requested]));
  const denied = attempts.filter((attempt) => !policyPermits(policy, targetOf.get(attempt.sessionId)!.key).permitted);
  return {
    affectedQueuedAttemptIds: denied.filter((attempt) =>
      attempt.state.delivery === 'prepared' && attempt.sendStartedAt === undefined && !isTurnTerminal(attempt.state)).map(
      ({ attemptId }) => attemptId,
    ).sort(),
    affectedActiveSessionIds: [...new Set(denied.filter((attempt) =>
      attempt.sendStartedAt !== undefined && !isTurnTerminal(attempt.state)).map(({ sessionId }) => sessionId))].sort(),
  };
}
