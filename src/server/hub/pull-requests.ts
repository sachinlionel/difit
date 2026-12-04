import { execFile } from 'child_process';
import { promisify } from 'util';

import type {
  HubBranchPullRequest,
  HubPrChecksState,
  HubPrReviewState,
  HubPullRequest,
  HubRepo,
} from '../../types/hub.js';

const run = promisify(execFile);

interface GhPullRequest extends HubPullRequest {
  headRefName: string;
  updatedAt: string;
  author?: { login?: string };
}

// One statusCheckRollup node: a CheckRun (status, conclusion) or a StatusContext (state).
export interface GhCheck {
  status?: string;
  conclusion?: string;
  state?: string;
}

const FAILED = new Set([
  'FAILURE',
  'ERROR',
  'CANCELLED',
  'TIMED_OUT',
  'ACTION_REQUIRED',
  'STARTUP_FAILURE',
]);

// Any failed check fails the PR; otherwise any unfinished one keeps it pending.
export function summarizeChecks(checks: GhCheck[] | undefined): HubPrChecksState | undefined {
  if (!checks?.length) return undefined;
  const results = checks.map((check) =>
    (
      check.conclusion ||
      check.state ||
      (check.status === 'COMPLETED' ? 'SUCCESS' : 'PENDING')
    ).toUpperCase(),
  );
  if (results.some((result) => FAILED.has(result))) return 'fail';
  if (results.some((result) => result === 'PENDING' || result === 'EXPECTED')) return 'pending';
  return 'pass';
}

const REVIEW: Record<string, HubPrReviewState> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes',
  REVIEW_REQUIRED: 'required',
};

// CI and review status for open PRs. Asked for separately, since statusCheckRollup on
// all 300 PRs makes the list call slow; a failure here just leaves the status off.
async function fetchOpenStatus(
  fullName: string,
): Promise<Map<number, Pick<HubPullRequest, 'checks' | 'review'>>> {
  const status = new Map<number, Pick<HubPullRequest, 'checks' | 'review'>>();
  try {
    const { stdout } = await run(
      'gh',
      [
        'pr',
        'list',
        '--repo',
        fullName,
        '--state',
        'open',
        '--limit',
        '100',
        '--json',
        'number,reviewDecision,statusCheckRollup',
      ],
      { maxBuffer: 32 * 1024 * 1024 },
    );
    const pulls = JSON.parse(stdout) as {
      number: number;
      reviewDecision?: string;
      statusCheckRollup?: GhCheck[];
    }[];
    for (const pull of pulls) {
      const checks = summarizeChecks(pull.statusCheckRollup);
      const review = REVIEW[pull.reviewDecision ?? ''];
      status.set(pull.number, { ...(checks ? { checks } : {}), ...(review ? { review } : {}) });
    }
  } catch {
    // Leave the badges without status.
  }
  return status;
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
    const { checks, review } = pull;
    result[branch] = {
      number,
      url,
      title,
      state,
      isDraft,
      ...(mergedAt ? { mergedAt } : {}),
      ...(headRefOid ? { headRefOid } : {}),
      ...(baseRefName ? { baseRefName } : {}),
      ...(checks ? { checks } : {}),
      ...(review ? { review } : {}),
    };
  }
  return result;
}

async function fetchPullRequests(
  fullName: string,
  author: string | undefined,
): Promise<RepoPullRequests> {
  const statusRequest = fetchOpenStatus(fullName);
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
  const status = await statusRequest;
  const pulls = (JSON.parse(stdout) as GhPullRequest[]).map((pull) => ({
    ...pull,
    ...(pull.state === 'OPEN' ? status.get(pull.number) : undefined),
  }));
  const openByAuthor = pulls
    .filter(
      (pull) =>
        pull.state === 'OPEN' &&
        !!author &&
        pull.author?.login?.toLowerCase() === author.toLowerCase(),
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map(({ number, url, title, state, isDraft, headRefName, checks, review }) => ({
      number,
      url,
      title,
      state,
      isDraft,
      branch: headRefName,
      ...(checks ? { checks } : {}),
      ...(review ? { review } : {}),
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
