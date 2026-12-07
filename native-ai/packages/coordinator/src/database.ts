import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { ensurePrivateDirectory } from '@native-ai/shared';

import type { CoordinatorDatabaseOptions } from './storage/contracts.ts';
import { CoordinatorLockError } from './storage/errors.ts';
import {
  acquireCoordinatorLock,
  initializeCoordinatorDatabase,
  releaseCoordinatorLock,
} from './storage/lifecycle.ts';
import { PlanningStateRepository } from './storage/repositories/planning-state.ts';

export * from './storage/contracts.ts';
export {
  ConversationChangedError, coordinatorFault, CoordinatorInvariantError, CoordinatorLockError, ResourceBusyError,
  RevisionConflictError, TaskNotActiveError, TURN_BUDGET_EXHAUSTED, TurnBudgetExhaustedError,
} from './storage/errors.ts';
export {
  capRefusal,
  holdsTurnLease,
  type TurnLeaseKind,
  type TurnLeaseUsage,
} from './storage/turn-lease.ts';

/** Sole owner of the local product database. DatabaseSync is safe here because all writes are short and
 * serialized; external/native work always occurs after the transaction commits. */
export class CoordinatorDatabase extends PlanningStateRepository {
  private constructor(
    databasePath: string,
    lockPath: string,
    lockFd: number,
    database: DatabaseSync,
    targets: CoordinatorDatabaseOptions['targets'],
  ) {
    super(databasePath, lockPath, lockFd, database, targets);
  }

  static async open(options: CoordinatorDatabaseOptions): Promise<CoordinatorDatabase> {
    if (!options.userDataDir.trim()) throw new Error('userDataDir is required');
    const userDataDir = resolve(options.userDataDir);
    await ensurePrivateDirectory(userDataDir, { label: 'coordinator data', repair: true });
    const databasePath = join(userDataDir, options.databaseFileName ?? 'coordinator.sqlite');
    const lockPath = `${databasePath}.lock`;
    const lockFd = acquireCoordinatorLock(lockPath, (message) => new CoordinatorLockError(message));
    let database: DatabaseSync | undefined;
    try {
      database = initializeCoordinatorDatabase(databasePath);
      return new CoordinatorDatabase(databasePath, lockPath, lockFd, database, options.targets);
    } catch (error) {
      let failure = error;
      try { database?.close(); } catch (closeError) { failure = closeError; }
      releaseCoordinatorLock(lockFd, lockPath);
      throw failure;
    }
  }
}
