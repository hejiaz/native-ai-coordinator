import { promises as fs } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

import { resolveContained, serializeByKey, superviseChild } from '@native-ai/shared';

export interface CreateWorktreeRequest {
  /** Worktree creation is opt-in and only valid for actually overlapping version-controlled edits. */
  purpose: 'overlapping_version_controlled_edits';
  worktreeId: string;
  /** Required commit-ish; it is resolved once and the immutable commit is returned. */
  baseline: string;
  worktreePath: string;
}

export interface WorktreeHandle {
  worktreeId: string;
  repositoryRoot: string;
  worktreePath: string;
  baselineCommit: string;
}

export interface IntegrateWorktreeRequest {
  worktreePath: string;
  baselineCommit: string;
  resultCommit: string;
}

export interface IntegrationResult {
  baselineCommit: string;
  resultCommit: string;
  targetCommit: string;
}

export interface CleanupWorktreeRequest {
  worktreePath: string;
  /** The exact committed result that the caller says was published/integrated. */
  publishedCommit: string;
  /** Exact continuing native sessions that still depend on this checkout. Cleanup requires an empty list. */
  activeSessionIds: readonly string[];
}

export interface DiscardWorktreeRequest {
  /** The checkout's recorded path; it may already be gone. */
  worktreePath: string;
  /** Exact continuing native sessions that still depend on this checkout. Discarding requires an empty list. */
  activeSessionIds: readonly string[];
  /** The app's own folder for checkouts: the only place a checkout Git cannot discard is deleted from directly. */
  checkoutsFolder: string;
}

export class WorktreeError extends Error {}

const integrationTails = new Map<string, Promise<void>>();

/** How long one Git command, with its hooks, may run; past it, it is ended and its repository is free again. */
const GIT_TIMEOUT_MS = 5 * 60 * 1000;
const GIT_OUTPUT_BYTES = 16 * 1024 * 1024;

/** Small opt-in Git worktree lifecycle for overlapping version-controlled edits. */
export class WorktreeManager {
  private readonly configuredRepositoryRoot: string;
  private readonly git: Git;

  constructor(configuredRepositoryRoot: string, { gitTimeoutMs = GIT_TIMEOUT_MS }: { gitTimeoutMs?: number } = {}) {
    this.configuredRepositoryRoot = configuredRepositoryRoot;
    this.git = gitRunner(gitTimeoutMs);
  }

  async create(request: CreateWorktreeRequest): Promise<WorktreeHandle> {
    if (request.purpose !== 'overlapping_version_controlled_edits') {
      throw new WorktreeError('worktrees are only permitted for overlapping version-controlled edits');
    }
    assertName(request.worktreeId, 'worktreeId');
    assertRevision(request.baseline, 'baseline');
    if (!isAbsolute(request.worktreePath)) throw new WorktreeError('worktreePath must be absolute');
    const repositoryRoot = await this.repositoryRoot();
    await assertClean(this.git, repositoryRoot, false, 'target repository');
    const baselineCommit = await resolveCommit(this.git, repositoryRoot, request.baseline);
    if (await exists(request.worktreePath)) throw new WorktreeError('worktreePath already exists');

    await this.git.run(repositoryRoot, ['worktree', 'add', '--detach', request.worktreePath, baselineCommit]);
    const worktreePath = await fs.realpath(request.worktreePath);
    await assertSameRepository(this.git, repositoryRoot, worktreePath);
    return { worktreeId: request.worktreeId, repositoryRoot, worktreePath, baselineCommit };
  }

  async integrate(request: IntegrateWorktreeRequest): Promise<IntegrationResult> {
    assertRevision(request.baselineCommit, 'baselineCommit');
    assertRevision(request.resultCommit, 'resultCommit');
    const repositoryRoot = await this.repositoryRoot();
    const worktreePath = await fs.realpath(resolve(request.worktreePath));
    await assertSameRepository(this.git, repositoryRoot, worktreePath);

    return serializeByKey(integrationTails, repositoryRoot, async () => {
      await assertClean(this.git, repositoryRoot, false, 'target repository');
      await assertClean(this.git, worktreePath, true, 'source worktree');
      const baselineCommit = await resolveCommit(this.git, repositoryRoot, request.baselineCommit);
      const resultCommit = await resolveCommit(this.git, worktreePath, request.resultCommit);
      const sourceHead = await resolveCommit(this.git, worktreePath, 'HEAD');
      if (sourceHead !== resultCommit) {
        throw new WorktreeError('resultCommit is not the current source worktree HEAD');
      }
      if (!(await isAncestor(this.git, worktreePath, baselineCommit, resultCommit))) {
        throw new WorktreeError('resultCommit does not descend from the explicit baseline');
      }

      const merged = await this.git.result(repositoryRoot, ['merge', '--no-ff', '--no-edit', '--', resultCommit]);
      if (merged.code !== 0) {
        // The target was clean, so whatever the stopped merge left in its index and files is undone, conflict or not.
        const aborted = await this.git.result(repositoryRoot, ['reset', '--merge']);
        if (aborted.code !== 0) {
          throw new WorktreeError(
            `worktree integration and merge abort failed: ${merged.stderr.trim()}; ${aborted.stderr.trim()}`,
          );
        }
        throw new WorktreeError(`worktree integration failed: ${merged.stderr.trim() || merged.stdout.trim()}`);
      }
      return {
        baselineCommit,
        resultCommit,
        targetCommit: await resolveCommit(this.git, repositoryRoot, 'HEAD'),
      };
    });
  }

  async cleanup(request: CleanupWorktreeRequest): Promise<void> {
    assertRevision(request.publishedCommit, 'publishedCommit');
    assertNoContinuingSession(request.activeSessionIds);
    const repositoryRoot = await this.repositoryRoot();
    const worktreePath = await fs.realpath(resolve(request.worktreePath));
    if (worktreePath === repositoryRoot) throw new WorktreeError('refusing to remove the target repository');
    await assertSameRepository(this.git, repositoryRoot, worktreePath);
    await assertClean(this.git, worktreePath, true, 'worktree cleanup');
    const publishedCommit = await resolveCommit(this.git, worktreePath, request.publishedCommit);
    const worktreeHead = await resolveCommit(this.git, worktreePath, 'HEAD');
    if (worktreeHead !== publishedCommit) {
      throw new WorktreeError('worktree HEAD does not match the declared published commit');
    }
    const targetHead = await resolveCommit(this.git, repositoryRoot, 'HEAD');
    if (!(await isAncestor(this.git, repositoryRoot, publishedCommit, targetHead))) {
      throw new WorktreeError('worktree result is not published in the target repository');
    }
    await this.git.run(repositoryRoot, ['worktree', 'remove', '--', worktreePath]);
  }

  /**
   * Throws away a checkout and its Git entry, unmerged and uncommitted work included. A checkout the repository lists
   * goes through Git alone, which removes only a working tree registered at exactly that path, never the
   * repository's own. One Git cannot remove, its repository gone or no longer knowing it, is deleted directly, but
   * only from inside `checkoutsFolder`.
   */
  async discard(request: DiscardWorktreeRequest): Promise<void> {
    assertNoContinuingSession(request.activeSessionIds);
    if (!isAbsolute(request.worktreePath)) throw new WorktreeError('worktreePath must be absolute');
    const repositoryRoot = await this.repositoryRoot().catch(() => undefined);
    if (repositoryRoot && await listsWorktree(this.git, repositoryRoot, request.worktreePath)) {
      await this.git.run(repositoryRoot, ['worktree', 'remove', '--force', '--', request.worktreePath]);
      return;
    }
    if (!(await exists(request.worktreePath))) return;
    const checkout = await resolveContained(request.checkoutsFolder, request.worktreePath);
    if (!checkout) throw new WorktreeError('the checkout lies outside the app\'s own folder for checkouts; it was kept');
    await fs.rm(checkout, { recursive: true, force: true });
  }

  private async repositoryRoot(): Promise<string> {
    const configured = await fs.realpath(resolve(this.configuredRepositoryRoot));
    const reported = resolve(await this.git.run(configured, ['rev-parse', '--show-toplevel']));
    const root = await fs.realpath(reported);
    if (root !== configured) throw new WorktreeError('configured repository root is not the Git top level');
    return root;
  }
}

async function assertSameRepository(git: Git, repositoryRoot: string, worktreePath: string): Promise<void> {
  const [repoCommon, worktreeCommon] = await Promise.all([
    commonGitDirectory(git, repositoryRoot),
    commonGitDirectory(git, worktreePath),
  ]);
  if (repoCommon !== worktreeCommon) throw new WorktreeError('worktree belongs to another repository');
}

/** Whether the repository lists a working tree at `worktreePath`, as recorded or as its real path now. */
async function listsWorktree(git: Git, repositoryRoot: string, worktreePath: string): Promise<boolean> {
  const paths = [resolve(worktreePath), await fs.realpath(worktreePath).catch(() => resolve(worktreePath))];
  const listed = (await git.run(repositoryRoot, ['worktree', 'list', '--porcelain', '-z'])).split('\0')
    .filter((field) => field.startsWith('worktree ')).map((field) => field.slice('worktree '.length));
  return listed.some((path) => paths.includes(path));
}

async function commonGitDirectory(git: Git, cwd: string): Promise<string> {
  const raw = await git.run(cwd, ['rev-parse', '--git-common-dir']);
  return fs.realpath(isAbsolute(raw) ? raw : resolve(cwd, raw));
}

async function assertClean(git: Git, cwd: string, includeUntracked: boolean, label: string): Promise<void> {
  const args = ['status', '--porcelain=v1'];
  if (!includeUntracked) args.push('--untracked-files=no');
  if ((await git.run(cwd, args)).trim()) {
    throw new WorktreeError(
      includeUntracked
        ? `${label} has uncommitted or untracked work`
        : `${label} has tracked or staged changes`,
    );
  }
}

async function resolveCommit(git: Git, cwd: string, revision: string): Promise<string> {
  assertRevision(revision, 'revision');
  return git.run(cwd, ['rev-parse', '--verify', `${revision}^{commit}`]);
}

async function isAncestor(git: Git, cwd: string, ancestor: string, descendant: string): Promise<boolean> {
  const result = await git.result(cwd, ['merge-base', '--is-ancestor', ancestor, descendant]);
  if (result.code === 0) return true;
  if (result.code === 1) return false;
  throw new WorktreeError(`cannot compare commits: ${result.stderr.trim()}`);
}

interface GitResult { code: number; stdout: string; stderr: string }

interface Git {
  /** Runs a command and returns its output, or throws with Git's own message. */
  run(cwd: string, args: string[]): Promise<string>;
  result(cwd: string, args: string[]): Promise<GitResult>;
}

/** Git commands bounded in time and output; one past its time fails like any refused command. */
function gitRunner(timeoutMs: number): Git {
  const result = async (cwd: string, args: string[]): Promise<GitResult> => {
    const run = await superviseChild('git', args, {
      cwd, env: process.env, timeoutMs, maxOutputBytes: GIT_OUTPUT_BYTES,
    }).done;
    const stopped = run.timedOut ? `git ${args[0]} did not finish within ${timeoutMs} ms`
      : run.truncated ? `git ${args[0]} printed more than ${GIT_OUTPUT_BYTES} bytes` : '';
    return { code: stopped ? 1 : run.code ?? 1, stdout: run.stdout, stderr: stopped || run.stderr };
  };
  return {
    result,
    run: async (cwd, args) => {
      const ran = await result(cwd, args);
      if (ran.code !== 0) throw new WorktreeError(`git ${args[0]} failed: ${ran.stderr.trim() || ran.stdout.trim()}`);
      return ran.stdout.trim();
    },
  };
}

function assertName(value: string, label: string): void {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) {
    throw new WorktreeError(`${label} must be non-empty and contain no null byte`);
  }
}

function assertRevision(value: string, label: string): void {
  assertName(value, label);
  if (value.startsWith('-')) throw new WorktreeError(`${label} may not begin with an option prefix`);
}

function assertNoContinuingSession(value: readonly string[]): void {
  if (!Array.isArray(value) || value.some((sessionId) => typeof sessionId !== 'string' || sessionId.trim() === '')) {
    throw new WorktreeError('activeSessionIds must be an array of non-empty session identities');
  }
  if (value.length > 0) throw new WorktreeError('worktree is still required by continuing native sessions');
}

async function exists(path: string): Promise<boolean> {
  try { await fs.lstat(path); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
