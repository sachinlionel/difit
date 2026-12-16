import { execFile, spawn } from 'child_process';
import { existsSync } from 'fs';
import { basename, dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';

import { listSessions } from '@anthropic-ai/claude-agent-sdk';
import express, { type Request, type Response } from 'express';

import type {
  HubAutomation,
  HubChat,
  HubEvent,
  HubGitHubRepo,
  HubNewTaskRequest,
  HubRepo,
  HubReviewPullRequest,
  HubReviews,
  HubSession,
  HubSnapshot,
} from '../../types/hub.js';

import { LEAN_LEVELS, type LeanLevel } from '../../types/agent.js';
import { resolveEditorOption } from '../../utils/editorOptions.js';
import {
  parseUserSettingsPatch,
  readUserConfig,
  updateUserClientSettings,
} from '../user-config.js';
import { localOnlyGuard } from '../local-guard.js';
import { listPersonas } from '../personas.js';

import {
  DEFAULT_DOCKER_AFTER_DAYS,
  DEFAULT_LARGE_FILE_MIN_MB,
  findLargeFiles,
  largeFileRoots,
  moveToTrash,
  planDockerCleanup,
  removeDockerImages,
} from './disk-cleanup.js';
import { CommandAutomations } from './command-automations.js';
import { HubStore } from './hub-store.js';
import { findingsToComments, parseReviewFindings, runGrokReview } from './grok-review.js';
import { EmbeddedPgconsole } from './pgconsole.js';
import { EmbeddedJupyter, jupyterUrl, listNotebooks, notebooksRoot } from './notebooks.js';
import { fetchPrView, mergePr, updatePrBranch } from './pr-view.js';
import { fetchReviews, pullRequestBranch } from './reviews.js';
import { applyCleanup, DEFAULT_CLEANUP_AFTER_DAYS, planCleanup } from './cleanup.js';
import { claudeConfigRepo } from './claude-config.js';
import { browserBundleId, chatAlert, sendDesktopNotification } from './desktop-notify.js';
import { checkWorktreeDelete, deleteWorktree } from './delete-worktree.js';
import {
  fetchAllPullRequests,
  githubLogin as fetchGithubLogin,
  type RepoPullRequests,
  withPullRequests,
} from './pull-requests.js';
import { discoverRepos } from './repos.js';
import {
  cleanBranchName,
  cleanProjectName,
  createBranchWorktree,
  createTaskWorktree,
  initProject,
  suggestBranchName,
} from './tasks.js';
import { WorktreeServers } from './worktree-servers.js';

const run = promisify(execFile);
const PULL_REQUEST_REFRESH_MS = 5 * 60_000;
const CLEANUP_INTERVAL_MS = 24 * 60 * 60_000;
const COMMAND_INTERVAL_MS = 60_000;
const REVIEWS_TTL_MS = 5 * 60_000;
// "Check again" faster than this reuses the last answer: GitHub allows 30 searches a minute.
const REVIEWS_MIN_REFRESH_MS = 60_000;
const CLIENT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'client');
// The difit checkout this hub runs from (dist/server/hub or src/server/hub, three levels up).
const SOURCE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

export interface HubOptions {
  port: number;
  host: string;
  roots: string[];
  owners: string[];
  // A root whose checkouts are throwaway (the /tmp/hub convention); they get a scratch badge.
  scratchRoot?: string;
  // Default for "idle this many days"; the Automation tab can change it and turn daily cleanup on.
  cleanupAfterDays?: number;
  // "cursor": worktree chats run on Grok through cursor-agent (difit hub --grok).
  engine?: 'claude' | 'cursor';
  // Replaces the running hub with a fresh process; set by the CLI.
  onRestart?: () => void;
}

export interface StartedHub {
  url: string;
  close: () => void;
}

export async function startHub(options: HubOptions): Promise<StartedHub> {
  const store = new HubStore();
  const clients = new Set<Response>();
  const broadcast = (event: HubEvent) => {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of clients) client.write(payload);
  };
  // Desktop notifications: the hub page reports whether it is in front, and with which browser,
  // so the chat on screen stays quiet and a click brings that browser forward.
  const presence: { active: boolean; browser?: string } = { active: false };
  const lastChats = new Map<string, HubChat>();
  const clickTargets = new Map<number, string>();
  let nextClickId = 1;
  const notifyChat = (chat: HubChat) => {
    const before = lastChats.get(chat.path);
    lastChats.set(chat.path, chat);
    if (store.automation().notifications === false) return;
    const onScreen = presence.active && servers.focusedPath === chat.path;
    const alert = chatAlert(before, chat, onScreen);
    if (!alert) return;
    const repo = repos.find((candidate) =>
      candidate.worktrees.some((worktree) => worktree.path === chat.path),
    );
    const branch = repo?.worktrees.find((worktree) => worktree.path === chat.path)?.branch;
    const clickId = nextClickId++;
    clickTargets.set(clickId, chat.path);
    if (clickTargets.size > 100) clickTargets.delete(clickId - 100);
    sendDesktopNotification({
      title: `${repo?.name ?? basename(chat.path)}: ${(chat.task ?? branch ?? '').slice(0, 80)}`,
      message: alert === 'waiting' ? 'Waiting for you' : 'Finished',
      group: chat.path,
      ...(presence.browser ? { activate: presence.browser } : {}),
      clickUrl: `http://localhost:${options.port}/api/hub/notification-click/${clickId}`,
    });
  };
  const servers = new WorktreeServers(
    store,
    (chat) => {
      broadcast({ type: 'chat', chat });
      notifyChat(chat);
    },
    `http://localhost:${options.port}`,
    options.engine,
  );

  let repos: HubRepo[] = [];
  // repo path -> head branch -> PR, filled in the background so GitHub never delays the list.
  let pullRequests = new Map<string, RepoPullRequests>();
  const githubLogin = fetchGithubLogin();
  const snapshot = (): HubSnapshot => {
    const claudeConfigPath = claudeConfigRepo();
    return {
      repos: repos.map((repo) => {
        const withPrs = withPullRequests(repo, pullRequests.get(repo.path));
        return {
          ...withPrs,
          worktrees: withPrs.worktrees.map((worktree) => {
            const lastUsed = store.get(worktree.path).lastUsed;
            return lastUsed === undefined ? worktree : { ...worktree, lastUsed };
          }),
        };
      }),
      chats: servers.chats(),
      ...(claudeConfigPath ? { claudeConfigPath } : {}),
      notifications: store.automation().notifications !== false,
    };
  };
  let pullRequestsLoaded: Promise<void> = Promise.resolve();
  const loadPullRequests = () => {
    pullRequestsLoaded = (async () => {
      pullRequests = await fetchAllPullRequests(repos, await githubLogin, pullRequests);
      broadcast({ type: 'snapshot', snapshot: snapshot() });
    })();
    return pullRequestsLoaded;
  };

  const automation = (): HubAutomation => {
    const stored = store.automation();
    return {
      autoCleanup: stored.autoCleanup ?? false,
      cleanupAfterDays:
        stored.cleanupAfterDays ?? options.cleanupAfterDays ?? DEFAULT_CLEANUP_AFTER_DAYS,
      ...(stored.lastCleanup ? { lastCleanup: stored.lastCleanup } : {}),
      largeFileMinMb: stored.largeFileMinMb ?? DEFAULT_LARGE_FILE_MIN_MB,
      dockerAuto: stored.dockerAuto ?? false,
      dockerAfterDays: stored.dockerAfterDays ?? DEFAULT_DOCKER_AFTER_DAYS,
      ...(stored.lastDockerCleanup ? { lastDockerCleanup: stored.lastDockerCleanup } : {}),
    };
  };
  // Only paths from the latest scan can be trashed.
  let scannedLargeFiles = new Set<string>();
  const runDockerCleanup = async (refs?: string[]) => {
    const plan = await planDockerCleanup(automation().dockerAfterDays);
    const allowed = plan.remove.map((image) => image.ref);
    const result = await removeDockerImages(
      refs ? allowed.filter((ref) => refs.includes(ref)) : allowed,
    );
    store.updateAutomation({ lastDockerCleanup: { at: Date.now(), ...result } });
    if (result.removed.length > 0) {
      console.log(`Removed ${result.removed.length} Docker image(s): ${result.removed.join(', ')}`);
    }
    return result;
  };
  const busy = (path: string) => servers.chat(path).state !== 'stopped';
  const planWorktreeCleanup = async () => {
    await pullRequestsLoaded;
    return planCleanup(snapshot().repos, { afterDays: automation().cleanupAfterDays, busy });
  };
  // Removes everything the plan allows, or only `paths` of it (picked in the Automation tab).
  const runCleanup = async (paths?: string[]) => {
    const plan = await planWorktreeCleanup();
    const chosen = paths ? plan.remove.filter((entry) => paths.includes(entry.path)) : plan.remove;
    const result = await applyCleanup(chosen);
    for (const removed of result.removed) store.remove(removed.path);
    store.updateAutomation({
      lastCleanup: {
        at: Date.now(),
        removed: result.removed.map((entry) => entry.path),
        failed: result.failed.map((entry) => `${entry.path}: ${entry.reason}`),
      },
    });
    if (result.removed.length > 0) {
      console.log(
        `Removed ${result.removed.length} worktree(s):\n` +
          result.removed.map((entry) => `  ${entry.path} (${entry.why})`).join('\n'),
      );
      await refresh();
    }
    return result;
  };
  const refresh = async () => {
    const configRepo = claudeConfigRepo();
    const discovered = await discoverRepos(
      options.roots,
      options.owners,
      configRepo ? [configRepo] : [],
    );
    repos = options.scratchRoot
      ? discovered.map((repo) =>
          repo.path.startsWith(`${options.scratchRoot}/`) ? { ...repo, scratch: true } : repo,
        )
      : discovered;
    broadcast({ type: 'snapshot', snapshot: snapshot() });
    void loadPullRequests();
  };
  await refresh();
  const commandAutomations = new CommandAutomations(store);
  // Daily, only while turned on in the Automation tab.
  const cleanupTimer = setInterval(() => {
    if (automation().autoCleanup) void runCleanup().catch(() => undefined);
    if (automation().dockerAuto) void runDockerCleanup().catch(() => undefined);
  }, CLEANUP_INTERVAL_MS);
  // Its own fast timer: a command with a time of day must fire near that time,
  // not at the hub's start-time anniversary.
  const commandTimer = setInterval(() => {
    commandAutomations.runDaily();
    // Daily todos finished yesterday come back once the day turns.
    if (store.reopenRepeatingTodos()) broadcast({ type: 'todos', todos: store.todos() });
  }, COMMAND_INTERVAL_MS);
  store.reopenRepeatingTodos();
  const pullRequestTimer = setInterval(() => void loadPullRequests(), PULL_REQUEST_REFRESH_MS);

  // An open PR compares against its own base (stacked PRs target another PR's branch).
  const baseBranchFor = (repo: HubRepo, path: string): { baseBranch?: string } => {
    const pr = snapshot()
      .repos.find((candidate) => candidate.path === repo.path)
      ?.worktrees.find((worktree) => worktree.path === path)?.pr;
    return pr?.state === 'OPEN' && pr.baseRefName ? { baseBranch: pr.baseRefName } : {};
  };

  const findRepo = (worktreePath: string) =>
    repos.find(
      (repo) =>
        repo.path === worktreePath ||
        repo.worktrees.some((worktree) => worktree.path === worktreePath),
    );

  // A task worktree the hub has not seen yet picks up its latest Claude Code session (as a copy,
  // in case a terminal still uses it). Main checkouts collect unrelated sessions, so start fresh.
  const previousSession = async (path: string, repo: HubRepo) => {
    const worktree = repo.worktrees.find((candidate) => candidate.path === path);
    if (store.get(path).sessionId || servers.chat(path).state !== 'stopped' || worktree?.isMain) {
      return {};
    }
    const [latest] = await listSessions({ dir: path, includeWorktrees: false, limit: 1 });
    return latest ? { forkFrom: latest.sessionId } : {};
  };

  const app = express();
  // Host/Origin gate first: this server can spawn agents, create worktrees and run
  // git; DNS rebinding would expose all of that to any web page without this check.
  app.use(localOnlyGuard);
  app.use(express.json());

  const handle =
    (handler: (req: Request, res: Response) => Promise<unknown>) =>
    async (req: Request, res: Response) => {
      try {
        res.json((await handler(req, res)) ?? { ok: true });
      } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
      }
    };

  const requireWorktree = (path: unknown): { path: string; repo: HubRepo } => {
    if (typeof path !== 'string') throw new Error('path is required');
    const repo = findRepo(path);
    if (!repo) throw new Error(`Not a known worktree: ${path}`);
    return { path, repo };
  };

  // Paths being deleted: their chat was stopped on purpose, so the client must not reopen it.
  const deleting = new Set<string>();
  const checkDelete = async (path: unknown) => {
    const worktree = requireWorktree(path);
    // The snapshot's copy carries PR info, which keepReason uses for squash merges.
    const repo =
      snapshot().repos.find((candidate) => candidate.path === worktree.repo.path) ?? worktree.repo;
    const check = await checkWorktreeDelete(repo, worktree.path);
    const chatState = servers.chat(worktree.path).state;
    if (
      (check.canDelete || check.canForce) &&
      (chatState === 'running' || chatState === 'waiting')
    ) {
      return {
        repo,
        check: {
          ...check,
          canDelete: false,
          canForce: false,
          reason: 'Claude is still working in this chat; wait for it or stop it first',
        },
      };
    }
    return { repo, check };
  };

  // The difit settings file (~/.difit/config.json), shared with every worktree's difit.
  app.get(
    '/api/user-settings',
    handle(async () => readUserConfig()),
  );

  app.put(
    '/api/user-settings',
    handle(async (req) => {
      const patch = parseUserSettingsPatch(req.body);
      if (!patch) throw new Error('Invalid user settings payload');
      return updateUserClientSettings(patch);
    }),
  );

  app.get('/api/hub/state', (_req, res) => {
    res.json(snapshot());
  });

  app.get('/api/hub/stream', (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(`data: ${JSON.stringify({ type: 'snapshot', snapshot: snapshot() })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'todos', todos: store.todos() })}\n\n`);
    clients.add(res);
    const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), 15_000);
    req.on('close', () => {
      clearInterval(keepAlive);
      clients.delete(res);
    });
  });

  // Rebuilds difit when the hub runs from a source checkout, then restarts the hub. A failed
  // build leaves the running hub alone and reports the last lines of its output.
  let restarting = false;
  app.post(
    '/api/hub/restart',
    handle(async () => {
      const onRestart = options.onRestart;
      if (!onRestart)
        throw new Error('This hub was not started from the CLI, so it cannot restart');
      if (restarting) throw new Error('The hub is already rebuilding');
      restarting = true;
      const fromSource =
        existsSync(join(SOURCE_DIR, 'src')) && existsSync(join(SOURCE_DIR, 'package.json'));
      try {
        if (fromSource) {
          await run('pnpm', ['build'], { cwd: SOURCE_DIR, maxBuffer: 64 * 1024 * 1024 });
        }
      } catch (error) {
        restarting = false;
        const { stdout, stderr } = error as { stdout?: string; stderr?: string };
        const output = `${stdout ?? ''}\n${stderr ?? ''}`.trim() || String(error);
        throw new Error(
          `Build failed; the hub keeps running.\n${output.split('\n').slice(-15).join('\n')}`,
          { cause: error },
        );
      }
      // Give the response time to reach the browser before the process goes.
      setTimeout(onRestart, 200);
      return { built: fromSource };
    }),
  );

  app.post(
    '/api/hub/refresh',
    handle(async () => {
      await refresh();
      return snapshot();
    }),
  );

  app.post(
    '/api/hub/open',
    handle(async (req) => {
      const { path, repo } = requireWorktree((req.body as { path?: unknown }).path);
      if (deleting.has(path)) throw new Error('This worktree is being deleted');
      servers.focus(path);
      return servers.start(path, {
        defaultBranch: repo.defaultBranch,
        ...baseBranchFor(repo, path),
        ...(await previousSession(path, repo)),
      });
    }),
  );

  app.post(
    '/api/hub/focus',
    handle(async (req) => {
      const path = (req.body as { path?: unknown }).path;
      servers.focus(typeof path === 'string' ? path : undefined);
      return Promise.resolve(undefined);
    }),
  );

  app.post(
    '/api/hub/stop',
    handle(async (req) => {
      const { path } = requireWorktree((req.body as { path?: unknown }).path);
      await servers.stop(path);
      return servers.chat(path);
    }),
  );

  app.get(
    '/api/hub/worktrees/delete-check',
    handle(async (req) => (await checkDelete(req.query.path)).check),
  );

  // Refuses anything that would lose work unless `force` is set and the check allows it (never
  // the main checkout or a busy chat). The Claude session transcript is kept, so it can still be
  // resumed from a terminal.
  app.post(
    '/api/hub/worktrees/delete',
    handle(async (req) => {
      const body = req.body as { path?: unknown; deleteBranch?: unknown; force?: unknown };
      const { repo, check } = await checkDelete(body.path);
      const force = body.force === true && check.canForce === true;
      if (!check.canDelete && !force)
        throw new Error(check.reason ?? 'This worktree cannot be deleted');
      if (deleting.has(check.path)) throw new Error('This worktree is already being deleted');
      deleting.add(check.path);
      try {
        await servers.stop(check.path);
        const result = await deleteWorktree(repo, check.path, {
          deleteBranch: body.deleteBranch === true,
          force,
        });
        store.remove(check.path);
        console.log(
          `Deleted worktree ${check.path}` +
            (result.branchDeleted ? ` and branch ${result.branch ?? ''}` : '') +
            (result.branchError ? ` (branch kept: ${result.branchError})` : ''),
        );
        await refresh();
        return result;
      } finally {
        deleting.delete(check.path);
      }
    }),
  );

  app.post(
    '/api/hub/tasks',
    handle(async (req) => {
      const body = req.body as Partial<HubNewTaskRequest>;
      const task = typeof body.task === 'string' ? body.task.trim() : '';
      if (!task) throw new Error('Describe the task');
      const requested = body.branch ? cleanBranchName(body.branch) : undefined;
      if (body.branch && !requested) {
        throw new Error('Branch must look like type/short-name, e.g. feat/model-registry');
      }
      let repoPath: string;
      let repoDefaultBranch: string;
      if (typeof body.newProject === 'string') {
        const name = cleanProjectName(body.newProject);
        if (!name) throw new Error('Project name must look like my-new-project');
        repoPath = await initProject(options.roots[0] ?? process.cwd(), name);
        repoDefaultBranch = 'main';
        console.log(`Created project ${repoPath}`);
      } else {
        const repo = repos.find((candidate) => candidate.path === body.repoPath);
        if (!repo) throw new Error('Pick a repository');
        repoPath = repo.path;
        repoDefaultBranch = repo.defaultBranch;
      }
      const created = await createTaskWorktree(
        repoPath,
        requested ?? (await suggestBranchName(task)),
      );
      const persona =
        typeof body.persona === 'string' && /^[a-z0-9][a-z0-9_-]*$/i.test(body.persona)
          ? body.persona
          : undefined;
      store.update(created.path, { task, ...(persona ? { persona } : {}) });
      await refresh();
      servers.focus(created.path);
      const chat = await servers.start(created.path, {
        defaultBranch: repoDefaultBranch,
        firstMessage: task,
      });
      return { ...created, chat };
    }),
  );

  // Checks out an existing branch (e.g. one of your PRs) in a new worktree and opens it.
  app.post(
    '/api/hub/checkout',
    handle(async (req) => {
      const body = req.body as { repoPath?: unknown; branch?: unknown };
      const repo = repos.find((candidate) => candidate.path === body.repoPath);
      if (!repo) throw new Error('Unknown repository');
      if (typeof body.branch !== 'string' || !body.branch.trim()) {
        throw new Error('branch is required');
      }
      const existing = repo.worktrees.find((worktree) => worktree.branch === body.branch);
      const path = existing?.path ?? (await createBranchWorktree(repo.path, body.branch)).path;
      if (!existing) await refresh();
      servers.focus(path);
      return { path };
    }),
  );

  // Opens a worktree folder in the local editor, for files the diff or a notebook
  // does not show (DIFIT_EDITOR or EDITOR picks the editor; VS Code by default).
  app.post(
    '/api/hub/open-editor',
    handle(async (req) => {
      const { path } = requireWorktree((req.body as { path?: unknown }).path);
      const preset = resolveEditorOption(process.env.DIFIT_EDITOR ?? process.env.EDITOR);
      if (!preset.command) {
        throw new Error('No editor configured; set DIFIT_EDITOR (e.g. vscode, cursor, zed)');
      }
      await new Promise<void>((resolvePromise, rejectPromise) => {
        const child = spawn(preset.command, [path], { stdio: 'ignore', detached: true });
        child.once('error', (error) =>
          rejectPromise(new Error(`Could not launch ${preset.command}: ${error.message}`)),
        );
        child.once('spawn', () => {
          child.unref();
          resolvePromise();
        });
      });
      return { path };
    }),
  );

  app.get(
    '/api/hub/cleanup',
    handle(async () => planWorktreeCleanup()),
  );

  app.post(
    '/api/hub/cleanup',
    handle(async (req) => {
      const body = req.body as { paths?: unknown };
      const paths = Array.isArray(body.paths)
        ? body.paths.filter((path): path is string => typeof path === 'string')
        : undefined;
      return runCleanup(paths);
    }),
  );

  // Review requests, cached for a few minutes: one GitHub search per team.
  let reviews: { at: number; value: Promise<HubReviews> } | undefined;
  let lastReviews: HubReviews | undefined;
  app.get(
    '/api/hub/reviews',
    handle(async (req) => {
      const age = reviews ? Date.now() - reviews.at : Infinity;
      if (
        !reviews ||
        age > REVIEWS_TTL_MS ||
        (req.query.refresh === '1' && age > REVIEWS_MIN_REFRESH_MS)
      ) {
        const value = fetchReviews(
          lastReviews,
          repos.flatMap((repo) => (repo.fullName ? [repo.fullName] : [])),
        );
        void value.then((result) => (lastReviews = result)).catch(() => undefined);
        reviews = { at: Date.now(), value };
        value.catch(() => {
          if (reviews?.value === value) reviews = undefined;
        });
      }
      const result = await reviews.value;
      const local = (pr: HubReviewPullRequest): HubReviewPullRequest => {
        const repo = repos.find((candidate) => candidate.fullName === pr.repo);
        return repo ? { ...pr, localPath: repo.path } : pr;
      };
      return {
        ...result,
        authored: (result.authored ?? []).map(local),
        mine: result.mine.map(local),
        teams: result.teams.map((team) => ({
          ...team,
          pullRequests: team.pullRequests.map(local),
        })),
        drafts: (result.drafts ?? []).map(local),
      };
    }),
  );

  // Marks one of your PRs ready for review or back to draft, or squash-merges it, with the gh CLI.
  app.post(
    '/api/hub/pr-action',
    handle(async (req) => {
      const body = req.body as { repo?: unknown; number?: unknown; action?: unknown };
      if (typeof body.repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(body.repo)) {
        throw new Error('repo must be owner/name');
      }
      if (typeof body.number !== 'number' || !Number.isInteger(body.number) || body.number < 1) {
        throw new Error('number is required');
      }
      const args =
        body.action === 'ready'
          ? ['pr', 'ready', String(body.number), '--repo', body.repo]
          : body.action === 'draft'
            ? ['pr', 'ready', String(body.number), '--repo', body.repo, '--undo']
            : body.action === 'merge'
              ? ['pr', 'merge', String(body.number), '--repo', body.repo, '--squash']
              : undefined;
      if (!args) throw new Error('action must be ready, draft or merge');
      try {
        await run('gh', args);
      } catch (error) {
        // gh's own complaint (from stderr) rather than execFile's "Command failed" line.
        const stderr = (error as { stderr?: unknown } | null)?.stderr;
        const text = typeof stderr === 'string' && stderr.trim() ? stderr : String(error);
        throw new Error(text.trim().split('\n')[0] ?? 'gh failed');
      }
      // The PR changed, so the next reviews request asks GitHub again.
      reviews = undefined;
      return { ok: true };
    }),
  );

  // Checks out a PR you were asked to review in its own worktree.
  app.post(
    '/api/hub/review-checkout',
    handle(async (req) => {
      const body = req.body as { repo?: unknown; number?: unknown };
      const repo = repos.find((candidate) => candidate.fullName === body.repo);
      if (!repo) throw new Error(`No local clone of ${String(body.repo)}. Clone it first.`);
      if (typeof body.number !== 'number') throw new Error('number is required');
      const branch = await pullRequestBranch(repo.fullName ?? '', body.number);
      const existing = repo.worktrees.find((worktree) => worktree.branch === branch);
      const path = existing?.path ?? (await createBranchWorktree(repo.path, branch)).path;
      if (!existing) await refresh();
      servers.focus(path);
      return { path };
    }),
  );

  app.get('/api/hub/notebooks', (_req, res) => {
    res.json({ root: notebooksRoot(), notebooks: listNotebooks() });
  });

  const embeddedJupyter = new EmbeddedJupyter([
    `http://localhost:${options.port}`,
    `http://127.0.0.1:${options.port}`,
  ]);
  // pgconsole, the Postgres editor in the Postgres panel; started on first open.
  const pgconsole = new EmbeddedPgconsole();
  app.post(
    '/api/hub/pgconsole',
    handle(async () => pgconsole.open()),
  );

  // A notebook shown in place of the diff.
  app.post(
    '/api/hub/notebooks/embed',
    handle(async (req) => {
      const { path } = req.body as { path?: unknown };
      if (typeof path !== 'string' || !listNotebooks().some((notebook) => notebook.path === path)) {
        throw new Error('Not a notebook in the notebooks folder');
      }
      return { url: await embeddedJupyter.url(path, req.headers.origin) };
    }),
  );

  app.post(
    '/api/hub/notebooks/open',
    handle(async (req) => {
      const { path } = req.body as { path?: unknown };
      if (typeof path !== 'string' || !listNotebooks().some((notebook) => notebook.path === path)) {
        throw new Error('Not a notebook in the notebooks folder');
      }
      return { url: await jupyterUrl(path) };
    }),
  );

  // The worktree's chat, once it is running and has nothing in flight.
  const idleChat = (path: string) => {
    const chat = servers.chat(path);
    if (!chat.url || chat.state === 'stopped' || chat.state === 'starting') {
      throw new Error('Open this worktree first, so its chat is running');
    }
    if (chat.state === 'running' || chat.state === 'waiting') {
      throw new Error('The chat is busy; try again when it is done');
    }
    return { ...chat, url: chat.url };
  };

  // Lean mode level of a worktree's chat; its own server reports changes here to be remembered.
  app.put(
    '/api/hub/lean',
    handle((req) => {
      const body = req.body as { path?: unknown; level?: unknown };
      const { path } = requireWorktree(body.path);
      if (!LEAN_LEVELS.includes(body.level as LeanLevel)) throw new Error('Unknown lean level');
      store.update(path, { lean: body.level as LeanLevel });
      return Promise.resolve({ ok: true });
    }),
  );

  app.post(
    '/api/hub/presence',
    handle((req) => {
      const body = req.body as { active?: unknown; userAgent?: unknown };
      presence.active = body.active === true;
      if (typeof body.userAgent === 'string') {
        const browser = browserBundleId(body.userAgent);
        if (browser) presence.browser = browser;
      }
      return Promise.resolve({ ok: true });
    }),
  );

  app.post(
    '/api/hub/notifications',
    handle(async (req) => {
      const enabled = (req.body as { enabled?: unknown }).enabled;
      if (typeof enabled !== 'boolean') throw new Error('enabled must be true or false');
      store.updateAutomation({ notifications: enabled });
      broadcast({ type: 'snapshot', snapshot: snapshot() });
      if (enabled) {
        sendDesktopNotification({
          title: 'difit hub',
          message: 'Notifications are on',
          group: 'difit-hub',
          ...(presence.browser ? { activate: presence.browser } : {}),
        });
      }
      return Promise.resolve({ ok: true });
    }),
  );

  // terminal-notifier calls this when a notification is clicked; the page opens the worktree.
  app.post(
    '/api/hub/notification-click/:id',
    handle((req) => {
      const path = clickTargets.get(Number(req.params.id));
      if (path) broadcast({ type: 'select', path });
      return Promise.resolve({ ok: true });
    }),
  );

  // Persona of a worktree's chat, remembered like the lean level.
  app.put(
    '/api/hub/persona',
    handle((req) => {
      const body = req.body as { path?: unknown; persona?: unknown };
      const { path } = requireWorktree(body.path);
      if (typeof body.persona !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/i.test(body.persona)) {
        throw new Error('Unknown persona');
      }
      store.update(path, { persona: body.persona });
      return Promise.resolve({ ok: true });
    }),
  );

  // The personas a chat can take on, for the New task picker.
  app.get(
    '/api/hub/personas',
    handle(async () =>
      (await listPersonas()).map(({ name, description }) => ({ name, description })),
    ),
  );

  // Lean review with Grok (via Cursor's CLI) in a throwaway copy of the worktree; its findings
  // become comments on the worktree's diff.
  const reviewing = new Set<string>();
  app.post(
    '/api/hub/lean/review',
    handle(async (req) => {
      const { path, repo } = requireWorktree((req.body as { path?: unknown }).path);
      const chat = servers.chat(path);
      if (!chat.url) throw new Error('Open this worktree first, so its diff is running');
      if (reviewing.has(path)) throw new Error('A review of this worktree is already running');
      reviewing.add(path);
      try {
        const baseBranch = baseBranchFor(repo, path).baseBranch ?? repo.defaultBranch;
        const text = await runGrokReview(path, `origin/${baseBranch}`);
        const findings = parseReviewFindings(text);
        let added = 0;
        if (findings.length > 0) {
          const response = await fetch(`${chat.url}/api/comment-imports`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(findingsToComments(findings)),
          });
          if (!response.ok) throw new Error(`difit did not take the comments (${response.status})`);
          added = findings.length;
        }
        return { added, text };
      } finally {
        reviewing.delete(path);
      }
    }),
  );

  // Asks the worktree's Claude chat to build a test notebook with the review-pr-notebook skill.
  app.post(
    '/api/hub/notebooks/make',
    handle(async (req) => {
      const body = req.body as { path?: unknown; notes?: unknown };
      const { path, repo } = requireWorktree(body.path);
      const notes = typeof body.notes === 'string' ? body.notes.trim() : '';
      const chat = idleChat(path);
      const worktree = snapshot()
        .repos.find((candidate) => candidate.path === repo.path)
        ?.worktrees.find((candidate) => candidate.path === path);
      const target = worktree?.pr
        ? `PR #${worktree.pr.number} (${worktree.pr.url})`
        : `the branch ${worktree?.branch ?? 'checked out here'}`;
      const text =
        `Use the review-pr-notebook skill to build a notebook for testing ${target} by hand. ` +
        `Put it in ${notebooksRoot()}/${repo.name}/<feat|fix|bug|chore>/, run every cell, ` +
        'commit it there, and open it in JupyterLab. ' +
        'Keep every cell short and human-like: commands a reviewer could type themselves ' +
        '(one shell command or a few lines of Python per cell, each preceded by a one-line ' +
        'markdown note), never long scripts packed into a single cell.' +
        (notes ? `\n\nThe reviewer asks you to focus on this: ${notes}` : '');
      const response = await fetch(`${chat.url}/api/agent/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      if (!response.ok) throw new Error(`The chat did not accept the request (${response.status})`);
      return { ok: true };
    }),
  );

  app.get(
    '/api/hub/large-files',
    handle(async () => {
      const roots = largeFileRoots(options.roots);
      const minMb = automation().largeFileMinMb;
      const files = await findLargeFiles(roots, minMb);
      scannedLargeFiles = new Set(files.map((file) => file.path));
      return { files, roots, minMb };
    }),
  );

  app.post(
    '/api/hub/large-files',
    handle((req) => {
      const { paths } = req.body as { paths?: unknown };
      if (!Array.isArray(paths)) throw new Error('paths is required');
      const allowed = paths.filter(
        (path): path is string => typeof path === 'string' && scannedLargeFiles.has(path),
      );
      const result = moveToTrash(allowed);
      for (const path of result.trashed) scannedLargeFiles.delete(path);
      return Promise.resolve(result);
    }),
  );

  app.get(
    '/api/hub/docker-images',
    handle(async () => planDockerCleanup(automation().dockerAfterDays)),
  );

  app.post(
    '/api/hub/docker-images',
    handle(async (req) => {
      const { refs } = req.body as { refs?: unknown };
      if (!Array.isArray(refs)) throw new Error('refs is required');
      return runDockerCleanup(refs.filter((ref): ref is string => typeof ref === 'string'));
    }),
  );

  app.get('/api/hub/apps', (_req, res) => {
    res.json(store.apps());
  });

  app.post(
    '/api/hub/apps',
    handle((req) => {
      const { apps } = req.body as { apps?: unknown };
      return Promise.resolve(store.setApps(apps));
    }),
  );

  app.get('/api/hub/todos', (_req, res) => {
    res.json(store.todos());
  });

  app.post(
    '/api/hub/todos',
    handle((req) => {
      const { text, worktree, source, context, repeat } = req.body as {
        text?: unknown;
        worktree?: unknown;
        source?: unknown;
        context?: unknown;
        repeat?: unknown;
      };
      if (typeof text !== 'string') throw new Error('text is required');
      const raw =
        typeof worktree === 'object' &&
        worktree !== null &&
        typeof (worktree as { path?: unknown }).path === 'string'
          ? (worktree as { path: string; label?: unknown })
          : undefined;
      // A chat sends only its cwd; label it like the sidebar does ("repo · branch").
      let linked: { path: string; label: string } | undefined;
      if (raw && typeof raw.label === 'string') {
        linked = { path: raw.path, label: raw.label };
      } else if (raw) {
        const repo = findRepo(raw.path);
        const branch = repo?.worktrees.find((entry) => entry.path === raw.path)?.branch;
        if (repo) linked = { path: raw.path, label: `${repo.name} · ${branch ?? 'detached'}` };
      }
      const todo = store.addTodo(text, linked, {
        ...(source === 'ai' ? { source } : {}),
        ...(typeof context === 'string' ? { context } : {}),
        ...(repeat === 'daily' ? { repeat } : {}),
      });
      broadcast({ type: 'todos', todos: store.todos() });
      return Promise.resolve(todo);
    }),
  );

  // Sends a todo to its worktree's Claude chat, starting the worktree server if needed.
  app.post(
    '/api/hub/todos/send',
    handle(async (req) => {
      const { id } = req.body as { id?: unknown };
      if (typeof id !== 'string') throw new Error('id is required');
      const todo = store.todos().find((candidate) => candidate.id === id);
      if (!todo) throw new Error('No such todo');
      const target = (req.body as { path?: unknown }).path ?? todo.worktree?.path;
      const { path, repo } = requireWorktree(target);
      if (deleting.has(path)) throw new Error('This worktree is being deleted');
      servers.focus(path);
      await servers.start(path, {
        defaultBranch: repo.defaultBranch,
        ...baseBranchFor(repo, path),
        ...(await previousSession(path, repo)),
        firstMessage: todo.context
          ? `${todo.text}\n\nContext saved with this todo:\n${todo.context}`
          : todo.text,
      });
      return { path };
    }),
  );

  app.post(
    '/api/hub/todos/update',
    handle((req) => {
      const { id, text, done, repeat } = req.body as {
        id?: unknown;
        text?: unknown;
        done?: unknown;
        repeat?: unknown;
      };
      if (typeof id !== 'string') throw new Error('id is required');
      const todo = store.updateTodo(id, {
        ...(typeof text === 'string' ? { text } : {}),
        ...(typeof done === 'boolean' ? { done } : {}),
        ...(repeat === 'daily' || repeat === null ? { repeat } : {}),
      });
      broadcast({ type: 'todos', todos: store.todos() });
      return Promise.resolve(todo);
    }),
  );

  app.post(
    '/api/hub/todos/delete',
    handle((req) => {
      const { ids } = req.body as { ids?: unknown };
      if (!Array.isArray(ids)) throw new Error('ids is required');
      store.removeTodos(ids.filter((id): id is string => typeof id === 'string'));
      broadcast({ type: 'todos', todos: store.todos() });
      return Promise.resolve(store.todos());
    }),
  );

  app.get('/api/hub/automation', (_req, res) => {
    res.json(automation());
  });

  app.post(
    '/api/hub/automation',
    handle((req) => {
      const body = req.body as Record<string, unknown>;
      for (const key of ['autoCleanup', 'dockerAuto'] as const) {
        if (typeof body[key] === 'boolean') store.updateAutomation({ [key]: body[key] });
      }
      for (const key of ['cleanupAfterDays', 'dockerAfterDays', 'largeFileMinMb'] as const) {
        const value = body[key];
        if (value === undefined) continue;
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
          throw new Error(`${key} must be a whole number, at least 1`);
        }
        store.updateAutomation({ [key]: value });
      }
      return Promise.resolve(automation());
    }),
  );

  app.get('/api/hub/commands', (_req, res) => {
    res.json(commandAutomations.list());
  });

  // Only ids of commands stored in the hub state can run; the request never carries a command.
  app.post(
    '/api/hub/commands/run',
    handle((req) => {
      const { id } = req.body as { id?: unknown };
      if (typeof id !== 'string') throw new Error('id is required');
      void commandAutomations.start(id);
      return Promise.resolve(commandAutomations.list());
    }),
  );

  app.post(
    '/api/hub/commands/daily',
    handle((req) => {
      const { id, daily } = req.body as { id?: unknown; daily?: unknown };
      if (typeof id !== 'string' || typeof daily !== 'boolean') {
        throw new Error('id and daily are required');
      }
      commandAutomations.setDaily(id, daily);
      return Promise.resolve(commandAutomations.list());
    }),
  );

  // The PR conversation for a worktree's branch, rendered by the hub's PR pane
  // (GitHub refuses to be iframed, so the hub shows the PR itself).
  app.get(
    '/api/hub/pr',
    handle(async (req) => {
      const { path } = requireWorktree(req.query.path);
      return fetchPrView(path);
    }),
  );

  app.post(
    '/api/hub/pr/merge',
    handle(async (req) => {
      const body = req.body as { path?: unknown; method?: unknown };
      const { path } = requireWorktree(body.path);
      await mergePr(path, typeof body.method === 'string' ? body.method : undefined);
      return { ok: true };
    }),
  );

  app.post(
    '/api/hub/pr/update-branch',
    handle(async (req) => {
      const { path } = requireWorktree((req.body as { path?: unknown }).path);
      await updatePrBranch(path);
      return { ok: true };
    }),
  );

  app.get(
    '/api/hub/sessions',
    handle(async (req) => {
      const { path } = requireWorktree(req.query.path);
      const sessions = await listSessions({ dir: path, includeWorktrees: false, limit: 30 });
      return sessions.map(
        (session): HubSession => ({
          sessionId: session.sessionId,
          summary: session.customTitle ?? session.summary,
          lastModified: session.lastModified,
          ...(session.cwd ? { cwd: session.cwd } : {}),
          ...(session.gitBranch ? { gitBranch: session.gitBranch } : {}),
        }),
      );
    }),
  );

  // Continues a copy of a Claude Code session (e.g. one from the terminal) in a worktree's chat.
  app.post(
    '/api/hub/attach',
    handle(async (req) => {
      const body = req.body as { path?: unknown; sessionId?: unknown };
      const { path, repo } = requireWorktree(body.path);
      if (typeof body.sessionId !== 'string') throw new Error('sessionId is required');
      if (deleting.has(path)) throw new Error('This worktree is being deleted');
      servers.focus(path);
      return servers.restart(path, {
        defaultBranch: repo.defaultBranch,
        ...baseBranchFor(repo, path),
        forkFrom: body.sessionId,
      });
    }),
  );

  app.get(
    '/api/hub/github-repos',
    handle(async () => {
      const lists = await Promise.all(
        options.owners
          .filter((owner) => owner !== '*')
          .map(async (owner) => {
            try {
              const { stdout } = await run(
                'gh',
                [
                  'repo',
                  'list',
                  owner,
                  '--limit',
                  '1000',
                  '--no-archived',
                  '--json',
                  'nameWithOwner,description',
                ],
                { maxBuffer: 32 * 1024 * 1024 },
              );
              return JSON.parse(stdout) as { nameWithOwner: string; description?: string }[];
            } catch {
              return [];
            }
          }),
      );
      const local = new Map(
        repos.flatMap((repo) => (repo.fullName ? [[repo.fullName.toLowerCase(), repo.path]] : [])),
      );
      return lists.flat().map((repo): HubGitHubRepo => {
        const localPath = local.get(repo.nameWithOwner.toLowerCase());
        return {
          fullName: repo.nameWithOwner,
          ...(repo.description ? { description: repo.description } : {}),
          ...(localPath ? { localPath } : {}),
        };
      });
    }),
  );

  app.post(
    '/api/hub/clone',
    handle(async (req) => {
      const fullName = (req.body as { fullName?: unknown }).fullName;
      if (typeof fullName !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(fullName)) {
        throw new Error('fullName must look like owner/repo');
      }
      const target = join(options.roots[0] ?? process.cwd(), basename(fullName));
      if (existsSync(target)) throw new Error(`${target} already exists`);
      await run('gh', ['repo', 'clone', fullName, target]);
      await refresh();
      return { path: target };
    }),
  );

  app.use(express.static(CLIENT_DIR, { index: false }));
  app.get(/.*/, (_req, res) => {
    res.sendFile(join(CLIENT_DIR, 'hub.html'));
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve, reject) => {
    const listening = app.listen(options.port, options.host, (error?: Error) =>
      error ? reject(error) : resolve(listening),
    );
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : options.port;

  const close = () => {
    clearInterval(pullRequestTimer);
    clearInterval(cleanupTimer);
    clearInterval(commandTimer);
    servers.stopAll();
    embeddedJupyter.stop();
    pgconsole.stop();
    server.close();
  };
  return { url: `http://${options.host}:${port}`, close };
}
