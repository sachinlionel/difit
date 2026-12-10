// Shared types for `difit hub`: a sidebar of repos and worktrees, each with its own diff + chat.

export interface HubPullRequest {
  number: number;
  url: string;
  title: string;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  isDraft: boolean;
  // ISO time, for merged PRs.
  mergedAt?: string;
  // Last commit pushed to the PR.
  headRefOid?: string;
  // The branch the PR merges into.
  baseRefName?: string;
  // Open PRs only: CI across all checks, and where review stands.
  checks?: HubPrChecksState;
  review?: HubPrReviewState;
}

export type HubPrChecksState = 'pass' | 'fail' | 'pending';
export type HubPrReviewState = 'approved' | 'changes' | 'required';

// A pull request of yours whose branch is not checked out in any worktree yet.
export interface HubBranchPullRequest extends HubPullRequest {
  branch: string;
}

export interface HubWorktree {
  path: string;
  branch?: string;
  // The branch's pull request on GitHub (an open one wins over older closed ones).
  pr?: HubPullRequest;
  detached: boolean;
  isMain: boolean;
  prunable: boolean;
  lastActivity: number;
  // ms epoch: opened in the hub or its chat ran. Orders the sidebar together with lastActivity.
  lastUsed?: number;
}

export interface HubRepo {
  path: string;
  name: string;
  // Lives under the scratch root (/tmp/hub): a throwaway checkout, gone on reboot.
  scratch?: boolean;
  // "owner/name" on GitHub, when origin points there.
  fullName?: string;
  owner?: string;
  defaultBranch: string;
  worktrees: HubWorktree[];
  // Your open PRs without a worktree; opening one creates it.
  openPullRequests?: HubBranchPullRequest[];
  lastActivity: number;
}

type HubChatState = 'stopped' | 'starting' | 'idle' | 'running' | 'waiting' | 'error';

export interface HubChat {
  path: string;
  state: HubChatState;
  // URL of the worktree's own difit server, while it runs.
  url?: string;
  sessionId?: string;
  // The task the worktree was created for, if the hub created it.
  task?: string;
  // A turn finished while the chat was not on screen.
  unread?: boolean;
  error?: string;
}

export interface HubSnapshot {
  repos: HubRepo[];
  chats: Record<string, HubChat>;
  // ~/.claude when it is a git repo; the Claude button opens it.
  claudeConfigPath?: string;
  // Desktop notifications when a chat waits for you or finishes.
  notifications: boolean;
}

export type HubEvent =
  | { type: 'snapshot'; snapshot: HubSnapshot }
  | { type: 'chat'; chat: HubChat }
  // The whole todo list, sent on connect and after every change (chats add todos server-side,
  // so an open page cannot rely on its initial fetch).
  | { type: 'todos'; todos: HubTodo[] }
  // A desktop notification was clicked: open this worktree.
  | { type: 'select'; path: string };

export interface HubSession {
  sessionId: string;
  summary: string;
  lastModified: number;
  cwd?: string;
  gitBranch?: string;
}

export interface HubGitHubRepo {
  fullName: string;
  description?: string;
  // Local checkout, when one exists under the hub roots.
  localPath?: string;
}

export interface HubNewTaskRequest {
  // Exactly one of these: an existing repo's path, or a name for a fresh
  // git project created under the hub's first root.
  repoPath?: string;
  newProject?: string;
  task: string;
  branch?: string;
  // A persona name, "none", or "auto" (the default: picked from the task, like the model).
  persona?: string;
}

export interface HubCleanupEntry {
  repoPath: string;
  path: string;
  branch?: string;
  why: string;
  idleDays: number;
  // Set when the worktree is kept: what would be lost.
  reason?: string;
}

export interface HubCleanupPlan {
  remove: HubCleanupEntry[];
  skipped: HubCleanupEntry[];
  afterDays: number;
}

export interface HubWorktreeDeleteCheck {
  path: string;
  branch?: string;
  canDelete: boolean;
  // Set when it cannot be deleted: what would be lost.
  reason?: string;
  // It can still be deleted on purpose, giving up that work.
  canForce?: boolean;
}

export interface HubWorktreeDeleteResult {
  path: string;
  branch?: string;
  branchDeleted: boolean;
  // Why `git branch -d` refused; the worktree itself is still removed.
  branchError?: string;
}

export interface HubAutomation {
  autoCleanup: boolean;
  cleanupAfterDays: number;
  lastCleanup?: { at: number; removed: string[]; failed: string[] };
  largeFileMinMb: number;
  dockerAuto: boolean;
  dockerAfterDays: number;
  lastDockerCleanup?: { at: number; removed: string[]; failed: string[] };
}

export interface HubCommand {
  id: string;
  name: string;
  cwd: string;
  command: string[];
  daily: boolean;
  // Local "HH:MM"; the daily run then happens at or after this time.
  at?: string;
  running: boolean;
  lastRun?: { at: number; exitCode: number; durationMs: number; outputTail: string };
}

export interface HubLargeFile {
  path: string;
  size: number;
  modified: number;
}

export interface HubDockerImage {
  // What `docker rmi` gets: repo:tag, or the ID of an untagged image.
  ref: string;
  id: string;
  size: string;
  created: number;
  ageDays: number;
  // Set when the image is kept.
  reason?: string;
}

export interface HubDockerPlan {
  remove: HubDockerImage[];
  kept: HubDockerImage[];
  afterDays: number;
}

export interface HubReviewPullRequest {
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  updatedAt: string;
  author: string;
  // owner/name
  repo: string;
  // Path of your local clone, when you have one.
  localPath?: string;
}

export interface HubReviewTeam {
  // org/team
  slug: string;
  name: string;
  pullRequests: HubReviewPullRequest[];
  error?: string;
}

export interface HubReviews {
  // Your own open PRs.
  authored: HubReviewPullRequest[];
  authoredError?: string;
  mine: HubReviewPullRequest[];
  teams: HubReviewTeam[];
  // Others' open drafts in your repos: GitHub only asks reviewers once a draft is ready.
  drafts: HubReviewPullRequest[];
  draftsError?: string;
  fetchedAt: number;
}

// A pinned shortcut in the hub's Apps tab.
export interface HubApp {
  id: string;
  name: string;
  url: string;
}

export interface HubTodo {
  id: string;
  text: string;
  done: boolean;
  createdAt: number;
  doneAt?: number;
  // The worktree this todo is about, so it can be opened and the todo sent to its chat.
  worktree?: { path: string; label: string };
  // A recurring todo: done today, back on the list tomorrow.
  repeat?: 'daily';
  // Daily todos count a streak: consecutive local days completed, up to streakDay.
  streak?: number;
  // Local day ("YYYY-MM-DD") the streak last counted; a missed day clears both fields.
  streakDay?: string;
  // The longest streak this todo ever reached; survives a broken streak.
  bestStreak?: number;
  // Who added it: the user in the popover (absent or 'human'), or a Claude chat ('ai').
  source?: 'human' | 'ai';
  // Saved with AI additions: why the todo exists and what is needed to pick it up cold.
  context?: string;
}

// One conversation item on a PR: an issue comment, or a submitted review.
export interface HubPrTimelineEntry {
  kind: 'comment' | 'review';
  author: string;
  body: string;
  // ISO time.
  at: string;
  // Reviews only: APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED.
  reviewState?: string;
}

export interface HubPrCheck {
  name: string;
  // Lowercase: success, failure, pending, in_progress, ...
  status: string;
  url?: string;
}

// Everything the hub's inline PR pane shows, fetched live from GitHub via gh.
export interface HubPrView {
  number: number;
  title: string;
  url: string;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  isDraft: boolean;
  author: string;
  body: string;
  createdAt: string;
  baseRefName: string;
  headRefName: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  labels: string[];
  reviewDecision?: string;
  mergeable?: string;
  // CLEAN, BEHIND, BLOCKED, DIRTY, UNSTABLE, ...: what stands between this PR and merging.
  mergeStateStatus?: string;
  timeline: HubPrTimelineEntry[];
  checks: HubPrCheck[];
}

// Where a notebook sits in ~/pynbs: testing a PR or branch, or building knowledge.
export type HubNotebookKind =
  | 'feat'
  | 'fix'
  | 'bug'
  | 'chore'
  | 'learnings'
  | 'knowledge'
  | 'scratch'
  | 'other';

export interface HubNotebook {
  path: string;
  relativePath: string;
  name: string;
  title?: string;
  kind: HubNotebookKind;
  // For testing notebooks: the repo folder and the PR number from `pr<N>-...`.
  repo?: string;
  pr?: number;
  modified: number;
}
