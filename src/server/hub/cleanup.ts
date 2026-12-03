import type { HubRepo, HubWorktree } from '../../types/hub.js';

import { git } from './repos.js';

export const DEFAULT_CLEANUP_AFTER_DAYS = 45;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface CleanupCandidate {
  repoPath: string;
  path: string;
  branch?: string;
  // Why it qualifies, e.g. "PR #71 merged 2026-08-02" or "idle 60d".
  why: string;
  idleDays: number;
}

interface CleanupSkip extends CleanupCandidate {
  // What would be lost, e.g. "has uncommitted or untracked changes".
  reason: string;
}

export interface CleanupPlan {
  remove: CleanupCandidate[];
  skipped: CleanupSkip[];
  afterDays: number;
}

export interface CleanupResult {
  removed: CleanupCandidate[];
  failed: CleanupSkip[];
}

async function isAncestor(cwd: string, commit: string, of: string): Promise<boolean> {
  try {
    await git(cwd, ['merge-base', '--is-ancestor', commit, of]);
    return true;
  } catch {
    return false;
  }
}

async function hasCommit(cwd: string, commit: string): Promise<boolean> {
  try {
    await git(cwd, ['cat-file', '-e', `${commit}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

// Why a worktree is merged, or undefined when it is not.
async function mergedReason(repo: HubRepo, worktree: HubWorktree): Promise<string | undefined> {
  const pr = worktree.pr;
  if (pr?.state === 'MERGED') {
    return `PR #${pr.number} merged${pr.mergedAt ? ` ${pr.mergedAt.slice(0, 10)}` : ''}`;
  }
  if (pr?.state === 'OPEN') return undefined;
  // No merged PR (or a detached snapshot): merged when its commit is already on the default branch.
  const base = `origin/${repo.defaultBranch}`;
  return (await isAncestor(worktree.path, 'HEAD', base)) ? `commit is in ${base}` : undefined;
}

// Reasons a worktree must still be kept: anything that would be lost.
export async function keepReason(worktree: HubWorktree): Promise<string | undefined> {
  try {
    if ((await git(worktree.path, ['status', '--porcelain'])).length > 0) {
      return 'has uncommitted or untracked changes';
    }
    // Squash merges never put the branch's commits on main, and the branch is often deleted
    // after merging: everything up to the PR's last pushed commit is safe.
    const prHead = worktree.pr?.headRefOid;
    const knownPrHead = prHead && (await hasCommit(worktree.path, prHead)) ? prHead : undefined;
    if (knownPrHead && (await isAncestor(worktree.path, 'HEAD', knownPrHead))) return undefined;
    const unpushed = await git(worktree.path, [
      'rev-list',
      '--count',
      'HEAD',
      '--not',
      '--remotes',
      ...(knownPrHead ? [knownPrHead] : []),
    ]);
    if (Number(unpushed) > 0) return `has ${unpushed} commit(s) not on GitHub`;
  } catch (error) {
    return `could not inspect it (${error instanceof Error ? error.message.split('\n')[0] : String(error)})`;
  }
  return undefined;
}

// Linked worktrees whose work is merged, or that nobody touched for `afterDays` days.
export async function planCleanup(
  repos: HubRepo[],
  options: { afterDays?: number; now?: number; busy?: (path: string) => boolean } = {},
): Promise<CleanupPlan> {
  const afterDays = options.afterDays ?? DEFAULT_CLEANUP_AFTER_DAYS;
  const now = options.now ?? Date.now();
  const cutoff = now - afterDays * DAY_MS;
  const plan: CleanupPlan = { remove: [], skipped: [], afterDays };

  for (const repo of repos) {
    for (const worktree of repo.worktrees) {
      if (worktree.isMain || worktree.prunable) continue;
      const idleDays = worktree.lastActivity
        ? Math.floor((now - worktree.lastActivity) / DAY_MS)
        : 0;
      const idle = worktree.lastActivity > 0 && worktree.lastActivity <= cutoff;
      const merged = await mergedReason(repo, worktree);
      if (!merged && !idle) continue;

      const candidate: CleanupCandidate = {
        repoPath: repo.path,
        path: worktree.path,
        ...(worktree.branch ? { branch: worktree.branch } : {}),
        why: [merged, idle ? `idle ${idleDays}d` : undefined].filter(Boolean).join(', '),
        idleDays,
      };
      const reason = options.busy?.(worktree.path)
        ? 'its chat is open in the hub'
        : await keepReason(worktree);
      if (reason) {
        plan.skipped.push({ ...candidate, reason });
      } else {
        plan.remove.push(candidate);
      }
    }
  }
  return plan;
}

// `git worktree remove` without --force: git itself refuses if anything changed since planning.
// Branches are kept, so a worktree can be recreated from the sidebar.
export async function applyCleanup(candidates: CleanupCandidate[]): Promise<CleanupResult> {
  const result: CleanupResult = { removed: [], failed: [] };
  for (const candidate of candidates) {
    try {
      await git(candidate.repoPath, ['worktree', 'remove', candidate.path]);
      result.removed.push(candidate);
    } catch (error) {
      result.failed.push({
        ...candidate,
        reason: error instanceof Error ? (error.message.split('\n')[0] ?? '') : String(error),
      });
    }
  }
  return result;
}
