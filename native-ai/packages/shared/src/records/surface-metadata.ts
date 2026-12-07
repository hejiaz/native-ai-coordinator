import { record, text, v } from '../schema.ts';

/**
 * How a mode's files move: its session works in the workspace folder itself, or its files travel in the message and
 * its reply. The workspace package owns how each one moves bytes.
 */
export const DataPath = v.picklist(['folder', 'reply']);
export type DataPath = v.InferOutput<typeof DataPath>;

/** Honest disclosure for the account-holder's own subscription, never a routing or consent gate. */
export const TermsStance = v.pipe(record({
  label: v.picklist(['compatible', 'ambiguous', 'incompatible']),
  clauseRef: text(),
  personalUseRationale: text(),
  documentedPermission: v.optional(text()),
}), v.check(({ label, documentedPermission }) =>
  (label === 'compatible') === (documentedPermission !== undefined),
  'only a compatible terms stance must carry a documented permission'));
export type TermsStance = v.InferOutput<typeof TermsStance>;
export type TermsStanceLabel = TermsStance['label'];

/** One account policy entry; its permissions govern both planner and worker roles. */
export const AccountGroup = record({ id: text(), label: text() });
export type AccountGroup = v.InferOutput<typeof AccountGroup>;

/**
 * The kinds of mode, one list across vendors: what a Chat, Work, Deep research or coding-agent mode is good and bad at is
 * the same at every vendor, so the planner chooses the kind, then the vendor's model in it.
 */
export const MODE_KINDS = ['chat', 'work', 'deep_research', 'coding_agent'] as const;
export type ModeKind = (typeof MODE_KINDS)[number];
export const MODE_KIND_LABELS: Record<ModeKind, string> = {
  chat: 'Chat', work: 'Work', deep_research: 'Deep research', coding_agent: 'Coding agent',
};

/** The provider-owned facts the catalog needs, independent of account discovery and policy. */
export const SurfaceMetadata = record({
  /** The kind of mode it is, whose one profile the notes keep. */
  kind: v.picklist(MODE_KINDS),
  /** Native turn leases; sharing an allowance never merges these slots. */
  capacityPoolId: text(),
  /** Provider allowance metering, independently of concurrency. */
  quotaPoolId: text(),
  accountGroup: AccountGroup,
  label: text(),
  displayName: text(),
  termsStance: TermsStance,
  /** The mode's one data path; transport reads this declaration without copying it. */
  dataPath: v.optional(DataPath),
  planner: v.optional(v.literal(true)),
  searchesWeb: v.optional(v.literal(true)),
  /** What its owner should expect of its runs that is not usual, which the Accounts page says beside its account. */
  expectation: v.optional(text()),
});
export type SurfaceMetadata = v.InferOutput<typeof SurfaceMetadata>;

/** Run length classifies native work for capture planning; it never establishes completion. */
export const BrowserModeMetadata = record({
  metadata: SurfaceMetadata,
  runLength: v.picklist(['short', 'long']),
});
export type BrowserModeMetadata = v.InferOutput<typeof BrowserModeMetadata>;
