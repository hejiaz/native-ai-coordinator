import { join, resolve } from 'node:path';

import type { CatalogEntry, DerivedTarget } from '@native-ai/policy';

import { CoordinatorDatabase, type CoordinatorDatabaseOptions } from '../src/index.ts';

/** The targets each test database plans over, by database path, so a reopened database offers the same ones. */
const offered = new Map<string, readonly DerivedTarget[]>();

/**
 * Opens the coordinator database planning over the targets offerTargets gives it, as saved accounts and their
 * provider packages would offer them; none until then.
 */
export function openCoordinatorDatabase(options: CoordinatorDatabaseOptions): Promise<CoordinatorDatabase> {
  const databasePath = join(resolve(options.userDataDir), options.databaseFileName ?? 'coordinator.sqlite');
  return CoordinatorDatabase.open({ ...options, targets: () => offered.get(databasePath) ?? [] });
}

/** Offers `targets` to `database` from now on, in place of what it offered before. */
export function offerTargets(database: CoordinatorDatabase, targets: readonly DerivedTarget[]): void {
  offered.set(database.databasePath, structuredClone(targets));
}

/** Each entry as a target its account offers now, or offers but cannot use now for the reason `unavailable` gives. */
export function asTargets(entries: readonly CatalogEntry[], unavailable?: string): DerivedTarget[] {
  return entries.map((entry) => ({ entry: structuredClone(entry), ...unavailable !== undefined && { unavailable } }));
}

/** Why a signed-out account's targets cannot be used now. */
export const SIGNED_OUT = 'its latest check found it signed out: the page asks to log in';

/** The same targets once their accounts' latest checks find them signed out. */
export function signedOut(targets: readonly DerivedTarget[]): DerivedTarget[] {
  return asTargets(targets.map(({ entry }) => entry), SIGNED_OUT);
}
