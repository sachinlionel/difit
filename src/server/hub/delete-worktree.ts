import type { HubRepo, HubWorktreeDeleteCheck, HubWorktreeDeleteResult } from '../../types/hub.js';

import { keepReason } from './cleanup.js';
import { git } from './repos.js';

// git's own complaint (from stderr) rather than execFile's "Command failed: ..." line.
function gitError(error: unknown): string {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  const text = typeof stderr === 'string' && stderr.trim() ? stderr : String(error);
  return text.trim().split('\n')[0] ?? '';
}

// Whether one linked worktree can be removed without losing anything.
export async function checkWorktreeDelete(
  repo: HubRepo,
  path: string,
): Promise<HubWorktreeDeleteCheck> {
  const worktree = repo.worktrees.find((candidate) => candidate.path === path);
  if (!worktree) {
    return { path, canDelete: false, reason: `Not a worktree of ${repo.name}` };
  }
  const base = { path, ...(worktree.branch ? { branch: worktree.branch } : {}) };
  if (worktree.isMain) {
    return { ...base, canDelete: false, reason: 'This is the main checkout of the repository' };
  }
  const reason = await keepReason(worktree);
  return reason
    ? { ...base, canDelete: false, reason: `It ${reason}; deleting it would lose that work` }
    : { ...base, canDelete: true };
}

// `git worktree remove` without --force, so git refuses if anything changed since the check.
// The branch is only deleted with `git branch -d`, which refuses unmerged branches.
export async function deleteWorktree(
  repo: HubRepo,
  path: string,
  options: { deleteBranch?: boolean } = {},
): Promise<HubWorktreeDeleteResult> {
  const check = await checkWorktreeDelete(repo, path);
  if (!check.canDelete) throw new Error(check.reason ?? 'This worktree cannot be deleted');
  try {
    await git(repo.path, ['worktree', 'remove', path]);
  } catch (error) {
    throw new Error(`git refused to remove the worktree: ${gitError(error)}`, { cause: error });
  }
  const result: HubWorktreeDeleteResult = {
    path,
    ...(check.branch ? { branch: check.branch } : {}),
    branchDeleted: false,
  };
  if (!options.deleteBranch || !check.branch) return result;
  try {
    await git(repo.path, ['branch', '-d', check.branch]);
    return { ...result, branchDeleted: true };
  } catch (error) {
    return { ...result, branchError: gitError(error) };
  }
}
