import { execFile } from 'child_process';
import { promisify } from 'util';

import type { HubPrCheck, HubPrTimelineEntry, HubPrView } from '../../types/hub.js';

const run = promisify(execFile);

const FIELDS =
  'number,title,url,state,isDraft,author,body,createdAt,baseRefName,headRefName,' +
  'additions,deletions,changedFiles,labels,reviewDecision,mergeable,mergeStateStatus,' +
  'comments,reviews,statusCheckRollup';

interface RawActor {
  login?: string;
}

// `gh pr view --json` shapes; statusCheckRollup mixes CheckRun and StatusContext nodes.
interface RawPrView {
  number: number;
  title: string;
  url: string;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  isDraft: boolean;
  author?: RawActor;
  body?: string;
  createdAt: string;
  baseRefName: string;
  headRefName: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  labels?: { name: string }[];
  reviewDecision?: string;
  mergeable?: string;
  mergeStateStatus?: string;
  comments?: { author?: RawActor; body?: string; createdAt: string }[];
  reviews?: { author?: RawActor; body?: string; state: string; submittedAt: string }[];
  statusCheckRollup?: {
    __typename?: string;
    name?: string;
    status?: string;
    conclusion?: string;
    detailsUrl?: string;
    context?: string;
    state?: string;
    targetUrl?: string;
  }[];
}

function toCheck(entry: NonNullable<RawPrView['statusCheckRollup']>[number]): HubPrCheck {
  if (entry.__typename === 'StatusContext') {
    return {
      name: entry.context ?? 'status',
      status: (entry.state ?? 'pending').toLowerCase(),
      ...(entry.targetUrl ? { url: entry.targetUrl } : {}),
    };
  }
  return {
    name: entry.name ?? 'check',
    // A finished run reports its conclusion; a running one only its status.
    status: (entry.conclusion || entry.status || 'pending').toLowerCase(),
    ...(entry.detailsUrl ? { url: entry.detailsUrl } : {}),
  };
}

function mapPrView(raw: RawPrView): HubPrView {
  const timeline: HubPrTimelineEntry[] = [
    ...(raw.comments ?? []).map(
      (comment): HubPrTimelineEntry => ({
        kind: 'comment',
        author: comment.author?.login ?? 'unknown',
        body: comment.body ?? '',
        at: comment.createdAt,
      }),
    ),
    ...(raw.reviews ?? []).map(
      (review): HubPrTimelineEntry => ({
        kind: 'review',
        author: review.author?.login ?? 'unknown',
        body: review.body ?? '',
        at: review.submittedAt,
        reviewState: review.state,
      }),
    ),
  ].sort((a, b) => a.at.localeCompare(b.at));

  return {
    number: raw.number,
    title: raw.title,
    url: raw.url,
    state: raw.state,
    isDraft: raw.isDraft,
    author: raw.author?.login ?? 'unknown',
    body: raw.body ?? '',
    createdAt: raw.createdAt,
    baseRefName: raw.baseRefName,
    headRefName: raw.headRefName,
    additions: raw.additions,
    deletions: raw.deletions,
    changedFiles: raw.changedFiles,
    labels: (raw.labels ?? []).map((label) => label.name),
    ...(raw.reviewDecision ? { reviewDecision: raw.reviewDecision } : {}),
    ...(raw.mergeable ? { mergeable: raw.mergeable } : {}),
    ...(raw.mergeStateStatus ? { mergeStateStatus: raw.mergeStateStatus } : {}),
    timeline,
    checks: (raw.statusCheckRollup ?? []).map(toCheck),
  };
}

// difit's --comment startup shape: a thread pinned to a diff line.
export interface DifitStartupComment {
  type: 'thread';
  filePath: string;
  position: { side: 'old' | 'new'; line: number | { start: number; end: number } };
  body: string;
}

interface RawReviewThread {
  isResolved: boolean;
  path: string;
  line: number | null;
  startLine: number | null;
  diffSide: 'LEFT' | 'RIGHT';
  comments: { nodes: { author: { login: string } | null; body: string }[] };
}

const THREADS_QUERY =
  'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){' +
  'pullRequest(number:$number){reviewThreads(first:50){nodes{isResolved path line startLine ' +
  'diffSide comments(first:30){nodes{author{login} body}}}}}}}';

// The PR's unresolved inline review threads, as difit startup comments, so GitHub review
// comments appear on the right lines of the hub's diff. Empty when the branch has no PR.
export async function fetchPrDiffComments(worktreePath: string): Promise<DifitStartupComment[]> {
  const { stdout: prJson } = await run('gh', ['pr', 'view', '--json', 'number,url'], {
    cwd: worktreePath,
    timeout: 10_000,
  });
  const pr = JSON.parse(prJson) as { number: number; url: string };
  const [, owner, name] = new URL(pr.url).pathname.split('/');
  if (!owner || !name) return [];
  const { stdout } = await run(
    'gh',
    [
      'api',
      'graphql',
      '-f',
      `query=${THREADS_QUERY}`,
      '-F',
      `owner=${owner}`,
      '-F',
      `name=${name}`,
      '-F',
      `number=${pr.number}`,
    ],
    { cwd: worktreePath, timeout: 15_000, maxBuffer: 20 * 1024 * 1024 },
  );
  const parsed = JSON.parse(stdout) as {
    data?: {
      repository?: { pullRequest?: { reviewThreads?: { nodes?: RawReviewThread[] } } };
    };
  };
  const threads = parsed.data?.repository?.pullRequest?.reviewThreads?.nodes ?? [];
  const comments: DifitStartupComment[] = [];
  for (const thread of threads) {
    // Resolved threads are settled; outdated ones (line: null) have no line to pin to.
    if (thread.isResolved || thread.line === null) continue;
    const body = thread.comments.nodes
      .map((comment) => `**${comment.author?.login ?? 'unknown'}:** ${comment.body}`)
      .join('\n\n')
      .slice(0, 4000);
    if (!body) continue;
    comments.push({
      type: 'thread',
      filePath: thread.path,
      position: {
        side: thread.diffSide === 'LEFT' ? 'old' : 'new',
        line:
          thread.startLine !== null && thread.startLine !== thread.line
            ? { start: thread.startLine, end: thread.line }
            : thread.line,
      },
      body: `GitHub review (PR #${pr.number}):\n\n${body}`,
    });
  }
  return comments;
}

function friendlyGhError(cause: unknown): Error {
  const message = cause instanceof Error ? cause.message : String(cause);
  // gh prints the useful part after the command echo; keep it short for the UI.
  const line = message
    .split('\n')
    .map((part) => part.trim())
    .filter((part) => part && !part.startsWith('Command failed'))
    .join(' ');
  return new Error((line || message).slice(0, 500));
}

const MERGE_METHODS = new Set(['squash', 'merge', 'rebase']);

// Merges the worktree branch's PR. The branch is kept: the worktree still points at it.
export async function mergePr(worktreePath: string, method = 'squash'): Promise<void> {
  if (!MERGE_METHODS.has(method)) throw new Error(`Unknown merge method: ${method}`);
  try {
    await run('gh', ['pr', 'merge', `--${method}`], { cwd: worktreePath });
  } catch (cause) {
    throw friendlyGhError(cause);
  }
}

// Merges the base branch into the PR branch on GitHub (the "Update branch" button).
export async function updatePrBranch(worktreePath: string): Promise<void> {
  try {
    await run('gh', ['pr', 'update-branch'], { cwd: worktreePath });
  } catch (cause) {
    throw friendlyGhError(cause);
  }
}

// The PR of the worktree's checked-out branch, straight from GitHub via gh.
export async function fetchPrView(worktreePath: string): Promise<HubPrView> {
  let stdout: string;
  try {
    ({ stdout } = await run('gh', ['pr', 'view', '--json', FIELDS], {
      cwd: worktreePath,
      maxBuffer: 20 * 1024 * 1024,
    }));
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    if (/no pull requests found/i.test(message)) {
      throw new Error('This branch has no pull request yet');
    }
    throw new Error(`gh pr view failed: ${message.slice(0, 500)}`);
  }
  return mapPrView(JSON.parse(stdout) as RawPrView);
}
