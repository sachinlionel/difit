import { appendFileSync, existsSync, mkdirSync } from 'fs';
import { join } from 'path';

import { query } from '@anthropic-ai/claude-agent-sdk';

import { defaultBranch, git, parseWorktreeList } from './repos.js';

const WORKTREES_DIR = '.worktrees';
const BRANCH_NAME_TIMEOUT_MS = 20_000;

export function slugify(text: string, maxLength = 40): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return slug || 'task';
}

// Keeps what git accepts in a branch name and our own `<prefix>/<slug>` shape.
export function cleanBranchName(raw: string): string | undefined {
  const name = (
    raw
      .trim()
      .replace(/^[`'"]+|[`'"]+$/g, '')
      .split('\n')[0] ?? ''
  ).trim();
  return /^[a-z]+\/[a-z0-9][a-z0-9-]{1,50}$/.test(name) ? name : undefined;
}

export function fallbackBranchName(task: string): string {
  return `task/${slugify(task)}`;
}

// A plain directory name: no separators, no leading dot, nothing git or a shell would trip on.
export function cleanProjectName(raw: string): string | undefined {
  const name = raw.trim();
  return /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(name) ? name : undefined;
}

// A fresh git repo under `root` with one empty commit on main, so task worktrees
// (which branch off the default branch) work from the start.
export async function initProject(root: string, name: string): Promise<string> {
  const path = join(root, name);
  if (existsSync(path)) throw new Error(`${path} already exists`);
  mkdirSync(path, { recursive: true });
  await git(path, ['init', '--quiet', '-b', 'main']);
  await git(path, ['commit', '--quiet', '--allow-empty', '-m', 'chore: create project']);
  return path;
}

// Asks a small model for a conventional branch name; a slug of the task when that fails.
export async function suggestBranchName(task: string): Promise<string> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), BRANCH_NAME_TIMEOUT_MS);
  try {
    let answer = '';
    for await (const message of query({
      prompt: `Name a git branch for this task. Reply with only the name, shaped like <type>/<short-kebab-description> where type is one of feat, fix, refactor, docs, test, chore, perf, ci. At most 5 words in the description.\n\nTask: ${task}`,
      options: {
        model: 'haiku',
        maxTurns: 1,
        tools: [],
        settingSources: [],
        persistSession: false,
        abortController: abort,
      },
    })) {
      if (message.type === 'result' && message.subtype === 'success') {
        answer = message.result;
      }
    }
    return cleanBranchName(answer) ?? fallbackBranchName(task);
  } catch {
    return fallbackBranchName(task);
  } finally {
    clearTimeout(timer);
  }
}

async function branchExists(repoPath: string, branch: string): Promise<boolean> {
  try {
    await git(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

// Keeps `<repo>/.worktrees/` out of `git status` in the main checkout (a local-only exclude).
async function ignoreWorktreesDir(repoPath: string) {
  try {
    await git(repoPath, ['check-ignore', '-q', `${WORKTREES_DIR}/x`]);
  } catch {
    const gitDir = await git(repoPath, ['rev-parse', '--absolute-git-dir']);
    mkdirSync(join(gitDir, 'info'), { recursive: true });
    appendFileSync(join(gitDir, 'info', 'exclude'), `\n${WORKTREES_DIR}/\n`);
  }
}

function worktreePathFor(repoPath: string, branch: string): string {
  return join(repoPath, WORKTREES_DIR, slugify(branch.replace(/\//g, '-'), 60));
}

// Checks out an existing branch (local, or fetched from origin) in `<repo>/.worktrees/<slug>`.
export async function createBranchWorktree(
  repoPath: string,
  branch: string,
): Promise<{ path: string; branch: string }> {
  try {
    await git(repoPath, ['fetch', '--quiet', 'origin', branch]);
  } catch {
    // Offline, or the branch only exists locally.
  }
  // Git allows a branch in only one worktree; one made outside the hub (by hand,
  // by a skill) can sit at any path, so reuse it instead of failing on add.
  const listed = parseWorktreeList(await git(repoPath, ['worktree', 'list', '--porcelain']));
  const existing = listed.find((worktree) => worktree.branch === branch && !worktree.prunable);
  if (existing) return { path: existing.path, branch };
  const path = worktreePathFor(repoPath, branch);
  if (existsSync(path)) {
    throw new Error(`${path} already exists`);
  }
  await ignoreWorktreesDir(repoPath);
  if (await branchExists(repoPath, branch)) {
    await git(repoPath, ['worktree', 'add', path, branch]);
    // Catch up with commits pushed from elsewhere; a diverged branch is left as it is.
    await git(path, ['merge', '--ff-only', '--quiet', `origin/${branch}`]).catch(() => undefined);
  } else {
    await git(repoPath, ['worktree', 'add', '--track', '-b', branch, path, `origin/${branch}`]);
  }
  return { path, branch };
}

export interface CreatedWorktree {
  path: string;
  branch: string;
  base: string;
}

// New branch off the freshly fetched default branch, checked out in `<repo>/.worktrees/<slug>`.
export async function createTaskWorktree(
  repoPath: string,
  requestedBranch: string,
): Promise<CreatedWorktree> {
  const mainBranch = await defaultBranch(repoPath);
  let base = mainBranch;
  try {
    await git(repoPath, ['fetch', '--quiet', 'origin', mainBranch]);
    base = `origin/${mainBranch}`;
  } catch {
    // Offline or no origin: branch off the local default branch.
  }

  let branch = requestedBranch;
  let path = worktreePathFor(repoPath, branch);
  for (let suffix = 2; (await branchExists(repoPath, branch)) || existsSync(path); suffix++) {
    branch = `${requestedBranch}-${suffix}`;
    path = worktreePathFor(repoPath, branch);
  }

  await ignoreWorktreesDir(repoPath);
  await git(repoPath, ['worktree', 'add', '--no-track', '-b', branch, path, base]);
  return { path, branch, base };
}
