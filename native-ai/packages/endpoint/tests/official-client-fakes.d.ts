export type FakeClientKind = 'claude' | 'codex';

export interface FakeTurn {
  /** Workspace-relative file the turn writes, when its permission mode or sandbox lets it. */
  write?: string;
  /** How long Claude Code works after its init event before a turn that writes writes, replies and ends; 300 ms. */
  firstOutputMs?: number;
  reply?: string;
  /** The provider's refusal: Claude's error result, a Codex error event. */
  fail?: string;
  /** The client's sign-in has expired: it prints its authentication failure and exits 1. */
  authExpired?: boolean;
  /** The output is written in slices that cut characters apart. */
  splitUtf8?: boolean;
  /** A background child is left holding the output pipe; its pid is written beside the executable. */
  grandchild?: boolean;
  ignoreTerm?: boolean;
  hang?: boolean;
}

export interface FakeBehaviour {
  /** The signed-in account by email, or none. Codex takes a list: each app-server start reads the next login. */
  account?: string | null | Array<string | null>;
  /** How Claude Code bills the login. */
  authMethod?: 'claude.ai' | 'api_key';
  /** Claude Code's own default model, used when a turn names none. */
  defaultModel?: string;
  /**
   * Claude Code's auto mode approves a file edit inside the working directory without its classifier, as its
   * permission-modes page describes it. Unset, auto mode in print mode refuses a write no rule allows.
   */
  autoEditsInWorkingDirectory?: boolean;
  /** The models Codex's picker lists. */
  models?: Array<{ model: string; efforts?: string[]; hidden?: boolean }>;
  turn?: FakeTurn;
}

/** Writes a fake client named after `kind` into `dir`, behaving as `behaviour` says; returns its path. */
export function installFakeClient(dir: string, kind: FakeClientKind, behaviour: FakeBehaviour): Promise<string>;
export function setFakeBehaviour(executable: string, behaviour: FakeBehaviour): Promise<void>;
/** The schema each turn's reply was held to, in order. */
export function fakeSchemas(executable: string): Promise<unknown[]>;
/** The argv of every run of the fake so far, in order. */
export function fakeRuns(executable: string): Promise<string[][]>;
