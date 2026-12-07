import { absolutePath, bool, int, list, oneOf, record, text, v } from '../schema.ts';

/** One explicit workspace choice, independent of other products on the same native binding. */
export const AccountParticipation = record({ accountBindingId: text(), accountGroupId: text() });
export type AccountParticipation = v.InferOutput<typeof AccountParticipation>;
export const AccountParticipationList = v.pipe(list(AccountParticipation), v.check(
  (members) => new Set(members.map(({ accountBindingId, accountGroupId }) =>
    JSON.stringify([accountBindingId, accountGroupId]))).size === members.length,
  'must not repeat an account group',
));

/** The workspace owns admission; a shared native login never admits a sibling product implicitly. */
export function workspacePermitsTarget(
  participation: readonly AccountParticipation[], member: AccountParticipation,
): boolean {
  return participation.some(({ accountBindingId, accountGroupId }) =>
    accountBindingId === member.accountBindingId && accountGroupId === member.accountGroupId);
}

export const Workspace = record({
  workspaceId: text(),
  rootPath: absolutePath(),
  additionalRootPaths: list(absolutePath(), { unique: true }),
  displayName: text(),
  accountParticipation: AccountParticipationList,
});
export type WorkspaceRecord = v.InferOutput<typeof Workspace>;

export const WorkspaceTreeEntry = record({ relativePath: text(), kind: oneOf(['directory', 'file']) });
export type WorkspaceTreeEntry = v.InferOutput<typeof WorkspaceTreeEntry>;

/** A bounded listing of each authorized root, by root label and relative path only. */
export const WorkspaceTreeSnapshot = record({
  roots: list(record({
    rootId: text(),
    label: text(),
    entries: list(WorkspaceTreeEntry),
    omissions: record({ skippedSymlinks: int(0), unreadableDirectories: int(0), traversalLimitReached: bool() }),
  })),
});
export type WorkspaceTreeSnapshot = v.InferOutput<typeof WorkspaceTreeSnapshot>;