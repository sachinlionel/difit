import { execFile } from 'child_process';
import { promisify } from 'util';

import type { HubBranchPullRequest, HubPullRequest, HubRepo } from '../../types/hub.js';

const run = promisify(execFile);

interface GhPullRequest extends HubPullRequest {
  headRefName: string;
  updatedAt: string;
  author?: { login?: string };
}

export interface RepoPullRequests {
  byBranch: Record<string, HubPullRequest>;
  // Open PRs by `author`, newest first.
  openByAuthor: HubBranchPullRequest[];
}

// Per head branch: the open PR if there is one, otherwise the most recently updated.
export function pickPullRequests(pulls: GhPullRequest[]): Record<string, HubPullRequest> {
  const byBranch: Record<string, GhPullRequest> = {};
  for (const pull of pulls) {
    const current = byBranch[pull.headRefName];
    const isOpen = pull.state === 'OPEN';
    const currentIsOpen = current?.state === 'OPEN';
    const better =
      !current ||
      (isOpen && !currentIsOpen) ||
      (isOpen === currentIsOpen && pull.updatedAt > current.updatedAt);
    if (better) byBranch[pull.headRefName] = pull;
  }
  const result: Record<string, HubPullRequest> = {};
  for (const [branch, pull] of Object.entries(byBranch)) {
    const { number, url, title, state, isDraft, mergedAt, headRefOid, baseRefName } = pull;
    result[branch] = {
      number,
      url,
      title,
      state,
      isDraft,
      ...(mergedAt ? { mergedAt } : {}),
      ...(headRefOid ? { headRefOid } : {}),
      ...(baseRefName ? { baseRefName } : {}),
    };
  }
  return result;
}

async function fetchPullRequests(
  fullName: string,
  author: string | undefined,
): Promise<RepoPullRequests> {
  const { stdout } = await run(
    'gh',
    [
      'pr',
      'list',
      '--repo',
      fullName,
      '--state',
      'all',
      '--limit',
      '300',
      '--json',
      'number,url,title,state,isDraft,headRefName,updatedAt,author,mergedAt,headRefOid,baseRefName',
    ],
    { maxBuffer: 32 * 1024 * 1024 },
  );
  const pulls = JSON.parse(stdout) as GhPullRequest[];
  const openByAuthor = pulls
    .filter(
      (pull) =>
        pull.state === 'OPEN' &&
        !!author &&
        pull.author?.login?.toLowerCase() === author.toLowerCase(),
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map(({ number, url, title, state, isDraft, headRefName }) => ({
      number,
      url,
      title,
      state,
      isDraft,
      branch: headRefName,
    }));
  return { byBranch: pickPullRequests(pulls), openByAuthor };
}

// Attaches each worktree's PR, and lists your open PRs that have no worktree yet.
export function withPullRequests(repo: HubRepo, pulls: RepoPullRequests | undefined): HubRepo {
  if (!pulls) return repo;
  const checkedOut = new Set(repo.worktrees.map((worktree) => worktree.branch));
  const openPullRequests = pulls.openByAuthor.filter((pr) => !checkedOut.has(pr.branch));
  return {
    ...repo,
    worktrees: repo.worktrees.map((worktree) => {
      const pr =
        worktree.branch && worktree.branch !== repo.defaultBranch
          ? pulls.byBranch[worktree.branch]
          : undefined;
      return pr ? { ...worktree, pr } : worktree;
    }),
    ...(openPullRequests.length > 0 ? { openPullRequests } : {}),
  };
}

export async function githubLogin(): Promise<string | undefined> {
  try {
    const { stdout } = await run('gh', ['api', 'user', '-q', '.login']);
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

// PRs for every GitHub repo, a few `gh` calls at a time; repos gh cannot read are left out.
// A repo whose fetch fails keeps its `previous` entry, so one flaky gh call (offline,
// rate limit, expired token) never blanks PR badges that were already on screen.
export async function fetchAllPullRequests(
  repos: HubRepo[],
  author: string | undefined,
  previous?: Map<string, RepoPullRequests>,
  concurrency = 6,
): Promise<Map<string, RepoPullRequests>> {
  const result = new Map<string, RepoPullRequests>();
  const queue = repos.filter((repo) => repo.fullName);
  const worker = async () => {
    for (let repo = queue.shift(); repo; repo = queue.shift()) {
      try {
        result.set(repo.path, await fetchPullRequests(repo.fullName ?? '', author));
      } catch {
        const known = previous?.get(repo.path);
        if (known) result.set(repo.path, known);
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return result;
}
