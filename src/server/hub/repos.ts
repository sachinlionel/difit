import { execFile } from 'child_process';
import { readdir, stat } from 'fs/promises';
import { basename, join } from 'path';
import { promisify } from 'util';

import type { HubRepo, HubWorktree } from '../../types/hub.js';

const run = promisify(execFile);

export async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

// "git@github.com:iceye-ltd/foo.git" or "https://github.com/iceye-ltd/foo" -> "iceye-ltd/foo"
export function parseGitHubRemote(url: string): string | undefined {
  const match = url.trim().match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  return match ? `${match[1]}/${match[2]}` : undefined;
}

export function parseWorktreeList(porcelain: string): Omit<HubWorktree, 'lastActivity'>[] {
  const worktrees: Omit<HubWorktree, 'lastActivity'>[] = [];
  for (const block of porcelain.split('\n\n')) {
    const lines = block.split('\n');
    const path = lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length);
    if (!path || lines.includes('bare')) continue;
    const branch = lines.find((line) => line.startsWith('branch '))?.slice('branch '.length);
    worktrees.push({
      path,
      ...(branch ? { branch: branch.replace(/^refs\/heads\//, '') } : {}),
      detached: lines.includes('detached'),
      isMain: worktrees.length === 0,
      prunable: lines.some((line) => line.startsWith('prunable')),
    });
  }
  return worktrees;
}

async function mtime(path: string): Promise<number> {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return 0;
  }
}

// When a worktree was last touched: its HEAD moving or its index changing (staging, checkout).
async function worktreeActivity(path: string): Promise<number> {
  try {
    const gitDir = await git(path, ['rev-parse', '--absolute-git-dir']);
    return Math.max(await mtime(join(gitDir, 'index')), await mtime(join(gitDir, 'logs', 'HEAD')));
  } catch {
    return 0;
  }
}

export async function defaultBranch(repoPath: string): Promise<string> {
  try {
    const ref = await git(repoPath, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
    return ref.replace(/^origin\//, '');
  } catch {
    return 'main';
  }
}

export async function inspectRepo(path: string): Promise<HubRepo | undefined> {
  let remote: string | undefined;
  try {
    remote = parseGitHubRemote(await git(path, ['remote', 'get-url', 'origin']));
  } catch {
    remote = undefined;
  }
  const listed = parseWorktreeList(await git(path, ['worktree', 'list', '--porcelain']));
  const worktrees = await Promise.all(
    listed
      .filter((worktree) => !worktree.prunable)
      .map(async (worktree) => ({
        ...worktree,
        lastActivity: await worktreeActivity(worktree.path),
      })),
  );
  const [owner, name] = remote?.split('/') ?? [];
  return {
    path,
    name: name ?? basename(path),
    ...(remote && owner ? { fullName: remote, owner } : {}),
    defaultBranch: await defaultBranch(path),
    worktrees,
    lastActivity: Math.max(0, ...worktrees.map((worktree) => worktree.lastActivity)),
  };
}

// Git checkouts directly under each root whose GitHub owner is one of `owners`,
// plus local-only repos (no GitHub remote). Clones of other people's GitHub
// repos stay hidden.
// `extra`: repos listed by path, outside the roots (e.g. ~/.claude).
export async function discoverRepos(
  roots: string[],
  owners: string[],
  extra: string[] = [],
): Promise<HubRepo[]> {
  const wanted = new Set(owners.map((owner) => owner.toLowerCase()));
  // "*" lists repos from any owner, third-party clones included.
  const anyOwner = wanted.has('*');
  const candidates: string[] = [...extra];
  for (const root of roots) {
    let entries: string[];
    try {
      entries = await readdir(root);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = join(root, entry);
      // A main checkout has a .git directory; linked worktrees only have a .git file.
      if ((await stat(join(path, '.git')).catch(() => null))?.isDirectory()) {
        candidates.push(path);
      }
    }
  }
  const repos = await Promise.all(
    candidates.map((path) => inspectRepo(path).catch(() => undefined)),
  );
  return repos
    .filter(
      (repo): repo is HubRepo =>
        !!repo && (!repo.owner || anyOwner || wanted.has(repo.owner.toLowerCase())),
    )
    .sort((a, b) => b.lastActivity - a.lastActivity);
}
