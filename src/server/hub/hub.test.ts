import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { execFileSync } from 'child_process';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { claudeConfigRepo } from './claude-config.js';
import { applyCleanup, planCleanup } from './cleanup.js';
import { CommandAutomations } from './command-automations.js';
import { checkWorktreeDelete, deleteWorktree } from './delete-worktree.js';
import { parseDockerDate } from './disk-cleanup.js';
import { HubStore } from './hub-store.js';
import { pickPullRequests, summarizeChecks } from './pull-requests.js';
import { discoverRepos, inspectRepo, parseGitHubRemote, parseWorktreeList } from './repos.js';
import {
  cleanBranchName,
  cleanProjectName,
  createBranchWorktree,
  fallbackBranchName,
  initProject,
  slugify,
} from './tasks.js';

// A git hook (lefthook runs these tests on commit) sets GIT_INDEX_FILE, which would point the
// temp repos' git commands at the outer repo's index.
delete process.env.GIT_INDEX_FILE;

describe('parseGitHubRemote', () => {
  it('reads owner/name from ssh and https remotes', () => {
    expect(parseGitHubRemote('git@github.com:iceye-ltd/ml-sagemaker-toolkit.git')).toBe(
      'iceye-ltd/ml-sagemaker-toolkit',
    );
    expect(parseGitHubRemote('https://github.com/sachinlionel/reeltape')).toBe(
      'sachinlionel/reeltape',
    );
    expect(parseGitHubRemote('https://gitlab.com/a/b.git')).toBeUndefined();
  });
});

describe('discoverRepos', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('keeps owned and local-only repos, hides clones of other owners', async () => {
    dir = mkdtempSync(join(tmpdir(), 'difit-hub-'));
    const make = (name: string, remote?: string) => {
      const path = join(dir ?? '', name);
      execFileSync('git', ['init', '-q', path]);
      if (remote) execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: path });
    };
    make('local-notes');
    make('mine', 'git@github.com:me/mine.git');
    make('theirs', 'git@github.com:someone-else/theirs.git');

    const repos = await discoverRepos([dir], ['me']);
    expect(repos.map((repo) => repo.name).sort()).toEqual(['local-notes', 'mine']);
  });
  it('also lists repos given by path outside the roots, like ~/.claude', async () => {
    dir = mkdtempSync(join(tmpdir(), 'difit-hub-'));
    const config = join(dir, 'home', '.claude');
    execFileSync('git', ['init', '-q', config]);

    expect(claudeConfigRepo(config)).toBe(config);
    expect(claudeConfigRepo(join(dir, 'missing'))).toBeUndefined();
    const repos = await discoverRepos([join(dir, 'roots')], ['me'], [config]);
    expect(repos.map((repo) => repo.path)).toEqual([config]);
  });
});

describe('parseWorktreeList', () => {
  it('reads branches, detached and prunable worktrees, main first', () => {
    const porcelain = [
      'worktree /repo\nHEAD aaa\nbranch refs/heads/main',
      'worktree /repo/.worktrees/feat-x\nHEAD bbb\nbranch refs/heads/feat/x',
      'worktree /tmp/scratch\nHEAD ccc\ndetached',
      'worktree /gone\nHEAD ddd\nbranch refs/heads/old\nprunable gitdir file points to non-existent location',
    ].join('\n\n');

    expect(parseWorktreeList(porcelain)).toEqual([
      { path: '/repo', branch: 'main', detached: false, isMain: true, prunable: false },
      {
        path: '/repo/.worktrees/feat-x',
        branch: 'feat/x',
        detached: false,
        isMain: false,
        prunable: false,
      },
      { path: '/tmp/scratch', detached: true, isMain: false, prunable: false },
      { path: '/gone', branch: 'old', detached: false, isMain: false, prunable: true },
    ]);
  });
});

describe('branch names', () => {
  it('accepts conventional names and strips quotes', () => {
    expect(cleanBranchName('feat/add-retry-backoff')).toBe('feat/add-retry-backoff');
    expect(cleanBranchName('`fix/s3-upload`\n')).toBe('fix/s3-upload');
  });

  it('rejects chatty or malformed answers', () => {
    expect(cleanBranchName('Sure! feat/add-thing')).toBeUndefined();
    expect(cleanBranchName('feat/Add Thing')).toBeUndefined();
    expect(cleanBranchName('')).toBeUndefined();
  });

  it('falls back to a slug of the task', () => {
    expect(slugify('  Add retry/backoff to S3 upload!! ')).toBe('add-retry-backoff-to-s3-upload');
    expect(fallbackBranchName('???')).toBe('task/task');
  });
});

describe('summarizeChecks', () => {
  it('fails on any failed check, else pends on any unfinished one', () => {
    expect(summarizeChecks([])).toBeUndefined();
    expect(
      summarizeChecks([{ status: 'COMPLETED', conclusion: 'SUCCESS' }, { state: 'SUCCESS' }]),
    ).toBe('pass');
    expect(summarizeChecks([{ status: 'COMPLETED', conclusion: 'SKIPPED' }])).toBe('pass');
    expect(summarizeChecks([{ status: 'IN_PROGRESS' }, { state: 'SUCCESS' }])).toBe('pending');
    expect(summarizeChecks([{ state: 'PENDING' }])).toBe('pending');
    expect(
      summarizeChecks([{ status: 'IN_PROGRESS' }, { status: 'COMPLETED', conclusion: 'FAILURE' }]),
    ).toBe('fail');
    expect(summarizeChecks([{ state: 'ERROR' }])).toBe('fail');
  });
});

describe('pickPullRequests', () => {
  const pull = (number: number, state: 'OPEN' | 'MERGED' | 'CLOSED', updatedAt: string) => ({
    number,
    url: `https://github.com/o/r/pull/${number}`,
    title: `PR ${number}`,
    state,
    isDraft: false,
    headRefName: 'feat/x',
    updatedAt,
  });

  it('prefers the open PR, then the most recently updated', () => {
    expect(
      pickPullRequests([pull(1, 'CLOSED', '2026-10-20'), pull(2, 'OPEN', '2026-10-01')])['feat/x']
        ?.number,
    ).toBe(2);
    expect(
      pickPullRequests([pull(3, 'CLOSED', '2026-10-01'), pull(4, 'MERGED', '2026-10-05')])[
        'feat/x'
      ],
    ).toEqual({
      number: 4,
      url: 'https://github.com/o/r/pull/4',
      title: 'PR 4',
      state: 'MERGED',
      isDraft: false,
    });
  });
});

describe('HubStore', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("remembers each worktree's lean level across instances", () => {
    dir = mkdtempSync(join(tmpdir(), 'difit-hub-'));
    const path = join(dir, 'hub.json');
    const store = new HubStore(path);
    store.update('/repo/.worktrees/a', { lean: 'full' });
    store.update('/repo/.worktrees/b', { lean: 'lite' });
    store.update('/repo/.worktrees/a', { sessionId: 's1' });

    const reloaded = new HubStore(path);
    expect(reloaded.get('/repo/.worktrees/a').lean).toBe('full');
    expect(reloaded.get('/repo/.worktrees/b').lean).toBe('lite');
    expect(reloaded.get('/repo/.worktrees/c').lean).toBeUndefined();
  });

  it('persists per-worktree sessions across instances', () => {
    dir = mkdtempSync(join(tmpdir(), 'difit-hub-'));
    const path = join(dir, 'hub.json');
    const store = new HubStore(path);
    store.update('/repo/.worktrees/a', { task: 'do a' });
    store.update('/repo/.worktrees/a', { sessionId: 's1', port: 4980 });

    const reloaded = new HubStore(path);
    expect(reloaded.get('/repo/.worktrees/a')).toEqual({
      task: 'do a',
      sessionId: 's1',
      port: 4980,
    });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toHaveProperty('worktrees');
  });

  it('keeps todos across instances, newest first, with done times', () => {
    dir = mkdtempSync(join(tmpdir(), 'difit-hub-'));
    const path = join(dir, 'hub.json');
    const store = new HubStore(path);
    const first = store.addTodo('  write tests ');
    const second = store.addTodo('ship it');
    store.updateTodo(first.id, { done: true });

    const reloaded = new HubStore(path);
    expect(reloaded.todos().map((todo) => [todo.text, todo.done])).toEqual([
      ['ship it', false],
      ['write tests', true],
    ]);
    expect(reloaded.todos()[1]?.doneAt).toBeTypeOf('number');

    reloaded.updateTodo(first.id, { done: false });
    expect(reloaded.todos()[1]).not.toHaveProperty('doneAt');
    reloaded.removeTodos([second.id]);
    expect(new HubStore(path).todos().map((todo) => todo.id)).toEqual([first.id]);
  });

  it('reopens daily todos on the next day, not the same day', () => {
    dir = mkdtempSync(join(tmpdir(), 'difit-hub-'));
    const path = join(dir, 'hub.json');
    const store = new HubStore(path);
    const daily = store.addTodo('Meditate', undefined, { repeat: 'daily' });
    const once = store.addTodo('ship it');
    expect(daily.repeat).toBe('daily');
    store.updateTodo(daily.id, { done: true });
    store.updateTodo(once.id, { done: true });

    // Same day: nothing reopens.
    expect(store.reopenRepeatingTodos()).toBe(false);
    expect(store.todos().every((todo) => todo.done)).toBe(true);

    // Next day: only the daily todo reopens, and the change persists.
    const tomorrow = new Date(Date.now() + 24 * 60 * 60_000);
    expect(store.reopenRepeatingTodos(tomorrow)).toBe(true);
    const byId = new Map(new HubStore(path).todos().map((todo) => [todo.id, todo]));
    expect(byId.get(daily.id)?.done).toBe(false);
    expect(byId.get(daily.id)).not.toHaveProperty('doneAt');
    expect(byId.get(daily.id)?.repeat).toBe('daily');
    expect(byId.get(once.id)?.done).toBe(true);

    // The repeat flag can be cleared again.
    store.updateTodo(daily.id, { repeat: null });
    expect(store.todos().find((todo) => todo.id === daily.id)).not.toHaveProperty('repeat');
  });

  it('counts a streak of consecutive days on a daily todo', () => {
    dir = mkdtempSync(join(tmpdir(), 'difit-hub-'));
    const path = join(dir, 'hub.json');
    const store = new HubStore(path);
    const daily = store.addTodo('Meditate', undefined, { repeat: 'daily' });
    const day = (iso: string) => new Date(`${iso}T10:00:00`);

    // Day one starts the streak; un-checking the same day takes it back out.
    store.updateTodo(daily.id, { done: true }, day('2026-11-10'));
    expect(store.todos()[0]).toMatchObject({ streak: 1, bestStreak: 1 });
    store.updateTodo(daily.id, { done: false }, day('2026-11-10'));
    expect(store.todos()[0]).not.toHaveProperty('streak');
    store.updateTodo(daily.id, { done: true }, day('2026-11-10'));

    // The next day extends it.
    store.reopenRepeatingTodos(day('2026-11-11'));
    store.updateTodo(daily.id, { done: true }, day('2026-11-11'));
    expect(store.todos()[0]).toMatchObject({ streak: 2, bestStreak: 2 });

    // A skipped day breaks the streak (best stays); finishing starts over at one.
    store.reopenRepeatingTodos(day('2026-11-13'));
    expect(store.todos()[0]).not.toHaveProperty('streak');
    expect(store.todos()[0]?.bestStreak).toBe(2);
    store.updateTodo(daily.id, { done: true }, day('2026-11-13'));
    expect(new HubStore(path).todos()[0]).toMatchObject({ streak: 1, bestStreak: 2 });
  });

  it('counts a check-in just after midnight for the evening before', () => {
    dir = mkdtempSync(join(tmpdir(), 'difit-hub-'));
    const store = new HubStore(join(dir, 'hub.json'));
    const daily = store.addTodo('Read book', undefined, { repeat: 'daily' });
    const at = (iso: string) => new Date(iso);

    // Monday 23:30, then Wednesday 00:30 (still Tuesday night): no day was skipped.
    store.updateTodo(daily.id, { done: true }, at('2026-11-16T23:30:00'));
    expect(store.reopenRepeatingTodos(at('2026-11-17T02:00:00'))).toBe(false);
    store.reopenRepeatingTodos(at('2026-11-17T05:00:00'));
    expect(store.todos()[0]?.done).toBe(false);
    store.reopenRepeatingTodos(at('2026-11-18T00:30:00'));
    store.updateTodo(daily.id, { done: true }, at('2026-11-18T00:30:00'));
    expect(store.todos()[0]).toMatchObject({ streak: 2, bestStreak: 2 });

    // The routine stays done until 4am, then comes back for the new day.
    expect(store.reopenRepeatingTodos(at('2026-11-18T03:59:00'))).toBe(false);
    expect(store.reopenRepeatingTodos(at('2026-11-18T04:00:00'))).toBe(true);
    expect(store.todos()[0]).toMatchObject({ done: false, streak: 2 });
  });

  it('keeps a todo linked to its worktree across instances', () => {
    dir = mkdtempSync(join(tmpdir(), 'difit-hub-'));
    const path = join(dir, 'hub.json');
    const store = new HubStore(path);
    const worktree = { path: '/repos/difit/.worktrees/feat-x', label: 'difit · feat/x' };
    store.addTodo('fix the thing', worktree);
    store.addTodo('a global one');

    const todos = new HubStore(path).todos();
    expect(todos[0]).not.toHaveProperty('worktree');
    expect(todos[1]?.worktree).toEqual(worktree);
  });

  it('keeps an AI todo with its context, trimmed and capped', () => {
    dir = mkdtempSync(join(tmpdir(), 'difit-hub-'));
    const path = join(dir, 'hub.json');
    const store = new HubStore(path);
    store.addTodo('fix retry test', undefined, { source: 'ai', context: `  why and how  ` });
    store.addTodo('huge note', undefined, { source: 'ai', context: 'x'.repeat(5000) });
    store.addTodo('human one', undefined, { context: '   ' });

    const todos = new HubStore(path).todos();
    expect(todos[2]).toMatchObject({ source: 'ai', context: 'why and how' });
    expect(todos[1]?.context).toHaveLength(4000);
    expect(todos[0]).not.toHaveProperty('source');
    expect(todos[0]).not.toHaveProperty('context');
  });

  it('rejects empty todos and unknown ids', () => {
    dir = mkdtempSync(join(tmpdir(), 'difit-hub-'));
    const store = new HubStore(join(dir, 'hub.json'));
    expect(() => store.addTodo('   ')).toThrow('empty');
    expect(() => store.updateTodo('missing', { done: true })).toThrow('No such todo');
  });

  it('persists lastUsed but skips rewrites within the throttle window', () => {
    dir = mkdtempSync(join(tmpdir(), 'difit-hub-'));
    const path = join(dir, 'hub.json');
    const store = new HubStore(path);
    store.touch('/wt', 1_000_000);
    store.touch('/wt', 1_000_000 + 30_000);
    expect(new HubStore(path).get('/wt').lastUsed).toBe(1_000_000);
    store.touch('/wt', 1_000_000 + 61_000);
    expect(new HubStore(path).get('/wt').lastUsed).toBe(1_061_000);
  });
});

describe('CommandAutomations', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const setup = () => {
    dir = mkdtempSync(join(tmpdir(), 'difit-hub-'));
    const path = join(dir, 'hub.json');
    const store = new HubStore(path);
    const [seed] = store.commands();
    if (!seed) throw new Error('no seeded command');
    expect(seed.daily).toBe(false);
    expect(seed.command.slice(0, 4)).toEqual(['uv', 'run', 'reeltape', 'run']);
    store.updateCommand(seed.id, {
      cwd: dir,
      command: [process.execPath, '-e', "console.log('hi'); setTimeout(() => {}, 300)"],
    });
    return { store, path, id: seed.id, commands: new CommandAutomations(store) };
  };

  it('records the last run and refuses a concurrent run', async () => {
    const { path, id, commands } = setup();
    const finished = commands.start(id);
    expect(commands.list()[0]?.running).toBe(true);
    expect(() => commands.start(id)).toThrow('already running');
    const lastRun = await finished;

    expect(lastRun.exitCode).toBe(0);
    expect(lastRun.outputTail).toContain('hi');
    expect(commands.list()[0]?.running).toBe(false);
    expect(new HubStore(path).commands()[0]?.lastRun?.exitCode).toBe(0);
  });

  it('rejects an id that is not stored', () => {
    const { commands } = setup();
    expect(() => commands.start('rm-rf')).toThrow('No such command automation');
    expect(() => commands.setDaily('rm-rf', true)).toThrow('No such command automation');
  });

  it('runs daily commands only when turned on and not run in the last 20 hours', async () => {
    const { store, id, commands } = setup();
    commands.runDaily();
    expect(commands.list()[0]?.running).toBe(false);

    commands.setDaily(id, true);
    const now = Date.now();
    store.updateCommand(id, {
      lastRun: { at: now - 60_000, exitCode: 0, durationMs: 1, outputTail: '' },
    });
    commands.runDaily(now);
    expect(commands.list()[0]?.running).toBe(false);

    commands.runDaily(now + 21 * 60 * 60_000);
    expect(commands.list()[0]?.running).toBe(true);
    await vi.waitFor(() => expect(commands.list()[0]?.running).toBe(false));
  });
});

describe('createBranchWorktree', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('checks out an existing branch under .worktrees and keeps it out of git status', async () => {
    dir = mkdtempSync(join(tmpdir(), 'difit-hub-repo-'));
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    git('branch', 'feat/pr-cleanup');

    const created = await createBranchWorktree(dir, 'feat/pr-cleanup');

    expect(created.path).toBe(join(dir, '.worktrees', 'feat-pr-cleanup'));
    expect(git('-C', created.path, 'branch', '--show-current').trim()).toBe('feat/pr-cleanup');
    expect(git('status', '--porcelain')).toBe('');
  });
});

describe('initProject', () => {
  let dir: string | undefined;
  const identity = {
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@t',
  };
  const saved = Object.fromEntries(Object.keys(identity).map((key) => [key, process.env[key]]));
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('accepts plain directory names only', () => {
    expect(cleanProjectName('my-new-project')).toBe('my-new-project');
    expect(cleanProjectName('  spaced  ')).toBe('spaced');
    expect(cleanProjectName('../escape')).toBeUndefined();
    expect(cleanProjectName('has space')).toBeUndefined();
    expect(cleanProjectName('.hidden')).toBeUndefined();
    expect(cleanProjectName('')).toBeUndefined();
  });

  it('creates a git repo with an initial commit on main and refuses existing paths', async () => {
    Object.assign(process.env, identity);
    dir = mkdtempSync(join(tmpdir(), 'difit-hub-root-'));
    const path = await initProject(dir, 'demo');
    expect(path).toBe(join(dir, 'demo'));
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: path, encoding: 'utf8', stdio: 'pipe' });
    expect(git('branch', '--show-current').trim()).toBe('main');
    expect(git('rev-list', '--count', 'HEAD').trim()).toBe('1');
    await expect(initProject(dir, 'demo')).rejects.toThrow('already exists');
  });
});

describe('planCleanup / applyCleanup', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  // Real git worktree churn: slow under a parallel full-suite run, hence the long timeout.
  it(
    'removes merged or idle worktrees that are clean and pushed',
    { timeout: 30_000 },
    async () => {
      dir = realpathSync(mkdtempSync(join(tmpdir(), 'difit-hub-cleanup-')));
      const remote = join(dir, 'remote.git');
      const repoPath = join(dir, 'repo');
      const run = (cwd: string, ...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
          cwd,
          encoding: 'utf8',
          stdio: 'pipe',
        }).trim();
      run(dir, 'init', '-q', '--bare', '-b', 'main', remote);
      run(dir, 'clone', '-q', remote, repoPath);
      run(repoPath, 'commit', '-q', '--allow-empty', '-m', 'init');
      run(repoPath, 'push', '-q', 'origin', 'main');

      const addWorktree = (name: string) => {
        const path = join(dir ?? '', name);
        run(repoPath, 'worktree', 'add', '-q', '-b', name, path, 'origin/main');
        return path;
      };
      // merged: its commit is on origin/main
      const merged = addWorktree('merged');
      run(merged, 'commit', '-q', '--allow-empty', '-m', 'work');
      run(merged, 'push', '-q', 'origin', 'HEAD:main');
      // dirty: merged but has an untracked file
      const dirty = addWorktree('dirty');
      execFileSync('touch', [join(dirty, 'notes.txt')]);
      // squashed: PR merged, but one more local commit after the PR's last push
      const squashed = addWorktree('squashed');
      run(squashed, 'commit', '-q', '--allow-empty', '-m', 'pr work');
      const prHead = run(squashed, 'rev-parse', 'HEAD');
      run(squashed, 'commit', '-q', '--allow-empty', '-m', 'unpushed');
      // open: unmerged work in progress, never pushed
      const open = addWorktree('open');
      run(open, 'commit', '-q', '--allow-empty', '-m', 'wip');
      // stale: unmerged but pushed, and idle
      const stale = addWorktree('stale');
      run(stale, 'commit', '-q', '--allow-empty', '-m', 'pushed wip');
      run(stale, 'push', '-q', 'origin', 'stale');
      // recent: unmerged, touched recently
      const recent = addWorktree('recent');
      run(recent, 'commit', '-q', '--allow-empty', '-m', 'fresh');
      run(recent, 'push', '-q', 'origin', 'recent');
      // busy: merged, but its chat is open
      const busy = addWorktree('busy');
      run(repoPath, 'fetch', '-q');

      const now = Date.now();
      const old = now - 60 * 24 * 60 * 60 * 1000;
      const repo = await inspectRepo(repoPath);
      expect(repo).toBeDefined();
      const repos = [
        {
          ...repo!,
          defaultBranch: 'main',
          worktrees: repo!.worktrees.map((worktree) => ({
            ...worktree,
            lastActivity: worktree.path.endsWith('recent') ? now : old,
            ...(worktree.path.endsWith('squashed')
              ? {
                  pr: {
                    number: 9,
                    url: '',
                    title: '',
                    state: 'MERGED' as const,
                    isDraft: false,
                    mergedAt: new Date(old).toISOString(),
                    headRefOid: prHead,
                  },
                }
              : {}),
          })),
        },
      ];

      const plan = await planCleanup(repos, { now, busy: (path) => path === busy });

      expect(plan.remove.map((entry) => [entry.path, entry.why])).toEqual([
        [merged, 'commit is in origin/main, idle 60d'],
        [stale, 'idle 60d'],
      ]);
      expect(Object.fromEntries(plan.skipped.map((entry) => [entry.path, entry.reason]))).toEqual({
        [dirty]: 'has uncommitted or untracked changes',
        [squashed]: 'has 1 commit(s) not on GitHub',
        [open]: 'has 1 commit(s) not on GitHub',
        [busy]: 'its chat is open in the hub',
      });

      const result = await applyCleanup(plan.remove.slice(0, 1));
      expect(result.removed).toHaveLength(1);
      expect(run(repoPath, 'worktree', 'list')).not.toContain(merged);
      expect(run(repoPath, 'branch', '--list', 'merged')).toContain('merged');
    },
  );
});

describe('checkWorktreeDelete / deleteWorktree', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const setup = () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'difit-hub-delete-')));
    const root = dir;
    const remote = join(root, 'remote.git');
    const repoPath = join(root, 'repo');
    const run = (cwd: string, ...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
        cwd,
        encoding: 'utf8',
        stdio: 'pipe',
      }).trim();
    run(root, 'init', '-q', '--bare', '-b', 'main', remote);
    run(root, 'clone', '-q', remote, repoPath);
    run(repoPath, 'commit', '-q', '--allow-empty', '-m', 'init');
    run(repoPath, 'push', '-q', 'origin', 'main');
    const addWorktree = (name: string) => {
      const path = join(root, name);
      run(repoPath, 'worktree', 'add', '-q', '-b', name, path, 'origin/main');
      return path;
    };
    const loadRepo = async () => {
      const repo = await inspectRepo(repoPath);
      if (!repo) throw new Error('repo not found');
      return repo;
    };
    return { repoPath, run, addWorktree, loadRepo };
  };

  it('removes a clean, pushed worktree and keeps its branch by default', async () => {
    const { repoPath, run, addWorktree, loadRepo } = setup();
    const clean = addWorktree('clean');
    run(clean, 'commit', '-q', '--allow-empty', '-m', 'work');
    run(clean, 'push', '-q', 'origin', 'clean');
    const repo = await loadRepo();

    expect(await checkWorktreeDelete(repo, clean)).toEqual({
      path: clean,
      branch: 'clean',
      canDelete: true,
    });
    const result = await deleteWorktree(repo, clean);

    expect(result).toEqual({ path: clean, branch: 'clean', branchDeleted: false });
    expect(run(repoPath, 'worktree', 'list')).not.toContain(clean);
    expect(run(repoPath, 'branch', '--list', 'clean')).toContain('clean');
  });

  it('reports when git branch -d refuses, but still removes the worktree', async () => {
    const { repoPath, run, addWorktree, loadRepo } = setup();
    const pushed = addWorktree('pushed');
    run(pushed, 'commit', '-q', '--allow-empty', '-m', 'work');
    run(pushed, 'push', '-q', 'origin', 'pushed');

    const result = await deleteWorktree(await loadRepo(), pushed, { deleteBranch: true });

    // Pushed but not merged into main, and no upstream set, so -d refuses.
    expect(result.branchDeleted).toBe(false);
    expect(result.branchError).toContain('not fully merged');
    expect(run(repoPath, 'worktree', 'list')).not.toContain(pushed);
    expect(run(repoPath, 'branch', '--list', 'pushed')).toContain('pushed');
  });

  it('refuses dirty, unpushed and main worktrees and leaves them in place', async () => {
    const { repoPath, run, addWorktree, loadRepo } = setup();
    const dirty = addWorktree('dirty');
    execFileSync('touch', [join(dirty, 'notes.txt')]);
    const unpushed = addWorktree('unpushed');
    run(unpushed, 'commit', '-q', '--allow-empty', '-m', 'wip');
    const repo = await loadRepo();

    expect((await checkWorktreeDelete(repo, dirty)).reason).toBe(
      'It has uncommitted or untracked changes; deleting it would lose that work',
    );
    expect((await checkWorktreeDelete(repo, unpushed)).reason).toBe(
      'It has 1 commit(s) not on GitHub; deleting it would lose that work',
    );
    expect(await checkWorktreeDelete(repo, repoPath)).toMatchObject({ canDelete: false });
    await expect(deleteWorktree(repo, dirty)).rejects.toThrow('uncommitted or untracked');
    await expect(deleteWorktree(repo, repoPath)).rejects.toThrow('main checkout');
    const list = run(repoPath, 'worktree', 'list');
    expect(list).toContain(dirty);
    expect(list).toContain(unpushed);
  });

  it('force deletes unsaved work and unmerged branches, but never the main checkout', async () => {
    const { repoPath, run, addWorktree, loadRepo } = setup();
    const dirty = addWorktree('dirty');
    execFileSync('touch', [join(dirty, 'notes.txt')]);
    const unpushed = addWorktree('unpushed');
    run(unpushed, 'commit', '-q', '--allow-empty', '-m', 'wip');
    const repo = await loadRepo();

    expect(await checkWorktreeDelete(repo, repoPath)).not.toHaveProperty('canForce');
    await expect(deleteWorktree(repo, repoPath, { force: true })).rejects.toThrow('main checkout');
    await deleteWorktree(repo, dirty, { force: true });
    expect(await deleteWorktree(repo, unpushed, { force: true, deleteBranch: true })).toMatchObject(
      { branchDeleted: true },
    );

    const list = run(repoPath, 'worktree', 'list');
    expect(list).not.toContain(dirty);
    expect(list).not.toContain(unpushed);
    expect(run(repoPath, 'branch', '--list', 'unpushed')).toBe('');
  });
});

describe('parseDockerDate', () => {
  it('reads the docker images CreatedAt format', () => {
    expect(new Date(parseDockerDate('2026-09-10 12:00:00 +0300 EEST')).toISOString()).toBe(
      '2026-09-10T09:00:00.000Z',
    );
    expect(parseDockerDate('garbage')).toBeNaN();
  });
});
