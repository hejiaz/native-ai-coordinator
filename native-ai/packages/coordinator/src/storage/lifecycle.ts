import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { validatePolicy } from '@native-ai/policy';
import { ModelNotes, parse } from '@native-ai/shared';

import { createCoordinatorSchema, isCanonicalCoordinatorSchema } from './schema.ts';
import {
  parseStoredJson,
  STORED_RECORD_TABLES,
  storedGrant,
  storedObservation,
  validateStoredRecord,
  type StoredGrantRow,
  type StoredObservationRow,
  type StoredRow,
} from './validation/persisted-records.ts';

const BUSY_TIMEOUT_MS = 5_000;

/**
 * Opens the database at `databasePath`, creating this build's schema in a new one. A file this build cannot read, by
 * its schema or any record in it, is refused by name and left unmodified.
 */
export function initializeCoordinatorDatabase(databasePath: string): DatabaseSync {
  const sidecars = [`${databasePath}-wal`, `${databasePath}-shm`];
  const userSidecars = sidecars.filter((path) => existsSync(path));
  const existingState = inspectExistingDatabase(databasePath);
  if (typeof existingState === 'object') {
    // A read-only open of a WAL-mode file creates -wal/-shm files; remove only those the inspection created.
    for (const path of sidecars) if (!userSidecars.includes(path)) unlinkIfPresent(path);
    const files = userSidecars.length ? `that file together with ${userSidecars.join(' and ')}` : 'that file';
    // Coded as Node codes its own file errors, so the app can tell this refusal from an outage.
    throw Object.assign(new Error(
      `incompatible coordinator database ${existingState.refused} at ${databasePath}; it was left unmodified. ` +
        `Move ${files} aside to start fresh.`,
    ), { code: 'ERR_INCOMPATIBLE_DATABASE' });
  }
  const database = new DatabaseSync(databasePath);
  try {
    database.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=${BUSY_TIMEOUT_MS};`);
    if (existingState === 'empty') createCoordinatorSchema(database);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

export function acquireCoordinatorLock(lockPath: string, conflict: (message: string) => Error): number {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      writeFileSync(fd, `${process.pid}\n`, 'utf8');
      return fd;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let pid: number;
      try {
        pid = Number.parseInt(readFileSync(lockPath, 'utf8').trim(), 10);
      } catch (readError) {
        if ((readError as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw readError;
      }
      if (Number.isSafeInteger(pid) && processAlive(pid)) {
        throw conflict(`coordinator database is already owned by pid ${pid}`);
      }
      const staleClaim = `${lockPath}.stale-${process.pid}-${attempt}`;
      try {
        renameSync(lockPath, staleClaim);
      } catch (renameError) {
        if ((renameError as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw renameError;
      }
      try {
        const fd = openSync(lockPath, 'wx', 0o600);
        writeFileSync(fd, `${process.pid}\n`, 'utf8');
        return fd;
      } catch (createError) {
        if ((createError as NodeJS.ErrnoException).code !== 'EEXIST') throw createError;
      } finally {
        unlinkIfPresent(staleClaim);
      }
    }
  }
  throw conflict('coordinator database lock could not be acquired');
}

export function releaseCoordinatorLock(lockFd: number, lockPath: string): void {
  closeSync(lockFd);
  unlinkIfPresent(lockPath);
}

const SCHEMA_REFUSED = { refused: 'schema' } as const;

/**
 * What the file at `databasePath` holds, read only: nothing yet, this build's schema with every record readable, or
 * what this build cannot read in it.
 */
function inspectExistingDatabase(databasePath: string): 'empty' | 'canonical' | { refused: string } {
  if (!existsSync(databasePath)) return 'empty';
  let database: DatabaseSync;
  try {
    database = new DatabaseSync(databasePath, { readOnly: true });
  } catch {
    return SCHEMA_REFUSED;
  }
  try {
    const count = Number((database.prepare(
      `SELECT COUNT(*) AS count FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'`,
    ).get() as { count?: unknown }).count);
    if (count === 0) return 'empty';
    if (!isCanonicalCoordinatorSchema(database)) return SCHEMA_REFUSED;
    try {
      validateStoredRecords(database);
    } catch (error) {
      return { refused: `record (${error instanceof Error ? error.message : String(error)})` };
    }
    return 'canonical';
  } catch {
    return SCHEMA_REFUSED;
  } finally {
    database.close();
  }
}

/** Reads every stored record as this build's schemas define it, throwing at the first it cannot, named. */
function validateStoredRecords(database: DatabaseSync): void {
  const rows = <T>(sql: string) => database.prepare(sql).iterate() as IterableIterator<T>;
  for (const table of STORED_RECORD_TABLES) {
    for (const row of rows<StoredRow>(`SELECT * FROM ${table}`)) validateStoredRecord(table, row);
  }
  for (const row of rows<{ payload_json: string }>('SELECT payload_json FROM policy_revisions')) {
    validatePolicy(parseStoredJson(row.payload_json));
  }
  for (const row of rows<{ payload_json: string }>('SELECT payload_json FROM model_notes_revisions')) {
    parse(ModelNotes, parseStoredJson(row.payload_json), 'model notes');
  }
  for (const row of rows<StoredGrantRow>('SELECT * FROM grants')) storedGrant(row);
  for (const row of rows<StoredObservationRow>(
    'SELECT binding_id, observation_json FROM account_bindings WHERE observation_json IS NOT NULL',
  )) storedObservation(row);
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function unlinkIfPresent(path: string): void {
  try { unlinkSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

