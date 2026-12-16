import { spawn, type ChildProcess } from 'child_process';
import { get } from 'http';
import { fileURLToPath } from 'url';

import type { AgentEvent } from '../../types/agent.js';
import type { HubChat } from '../../types/hub.js';

import { claudeConfigRepo, EMPTY_TREE } from './claude-config.js';
import type { HubStore } from './hub-store.js';
import { fetchPrDiffComments, type DifitStartupComment } from './pr-view.js';
import { git } from './repos.js';

const CLI_PATH = fileURLToPath(new URL('../../cli/index.js', import.meta.url));
const FIRST_PORT = 4980;
const STARTUP_TIMEOUT_MS = 60_000;

export interface StartOptions {
  defaultBranch: string;
  // What the diff compares against: an open PR's base branch, else the default branch.
  baseBranch?: string;
  // Continue a copy of this session instead of the stored one (it may still be open elsewhere).
  forkFrom?: string;
  firstMessage?: string;
}

interface Running {
  child: ChildProcess;
  chat: HubChat;
  ready: Promise<HubChat>;
  pending: Set<string>;
  stopStream?: () => void;
  stopping?: boolean;
}

// Runs one `difit --claude` server per worktree and follows its chat, so chats keep working
// while another worktree is on screen.
export class WorktreeServers {
  private running = new Map<string, Running>();
  private focused: string | undefined;

  constructor(
    private readonly store: HubStore,
    private readonly onChange: (chat: HubChat) => void,
    // Passed to children as DIFIT_HUB_URL, so chats (the hub-todo skill) can call the hub API.
    private readonly hubUrl?: string,
    // "cursor" (difit hub --grok): chats run on Grok through cursor-agent.
    private readonly engine: 'claude' | 'cursor' = 'claude',
  ) {}

  chat(path: string): HubChat {
    const running = this.running.get(path);
    if (running) return running.chat;
    const stored = this.store.get(path);
    return {
      path,
      state: 'stopped',
      ...(stored.sessionId ? { sessionId: stored.sessionId } : {}),
      ...(stored.task ? { task: stored.task } : {}),
    };
  }

  chats(): Record<string, HubChat> {
    const chats: Record<string, HubChat> = {};
    for (const path of new Set([...Object.keys(this.store.all()), ...this.running.keys()])) {
      chats[path] = this.chat(path);
    }
    return chats;
  }

  get focusedPath(): string | undefined {
    return this.focused;
  }

  focus(path: string | undefined) {
    this.focused = path;
    if (path) this.store.touch(path);
    const running = path ? this.running.get(path) : undefined;
    if (running?.chat.unread) {
      this.update(running, { unread: false });
    }
  }

  async start(path: string, options: StartOptions): Promise<HubChat> {
    const existing = this.running.get(path);
    if (existing) {
      if (options.firstMessage) {
        await postMessage(await existing.ready, options.firstMessage);
      }
      return existing.ready;
    }

    const stored = this.store.get(path);
    // The PR's unresolved review threads, pinned onto the diff as startup comments. Fetched
    // alongside the base fetch; a worktree without a PR (or gh trouble) just gets none.
    const prCommentsPromise: Promise<DifitStartupComment[]> = fetchPrDiffComments(path).catch(
      () => [],
    );
    // Fetch the base first: a stale origin/<base> shows everyone else's changes since as part of
    // this branch (a year-old origin/main made a 9-file PR look like 256 files).
    const baseBranch = options.baseBranch ?? options.defaultBranch;
    await git(path, ['fetch', '--quiet', 'origin', baseBranch]).catch(() => undefined);
    const base = (await refExists(path, `origin/${baseBranch}`))
      ? `origin/${baseBranch}`
      : undefined;
    // The Claude config repo reads as whole files: the working tree against the empty tree.
    const configRepo = path === claudeConfigRepo();
    const prComments = await prCommentsPromise;
    const args = [
      CLI_PATH,
      '.',
      ...(configRepo ? [EMPTY_TREE] : base ? [base, '--merge-base'] : []),
      ...prComments.flatMap((comment) => ['--comment', JSON.stringify(comment)]),
      '--include-untracked',
      '--port',
      String(stored.port ?? (await this.freePortHint())),
      '--no-open',
      '--keep-alive',
      '--claude',
      ...(options.forkFrom
        ? ['--claude-fork', options.forkFrom]
        : stored.sessionId
          ? ['--claude-resume', stored.sessionId]
          : []),
    ];
    // NODE_ENV=development would make the child serve the dev-mode stub page
    // (meant for the Vite dev loop) instead of the built client the hub embeds.
    const env: NodeJS.ProcessEnv = { ...process.env, DIFIT_CLAUDE: '1' };
    if (this.hubUrl) env.DIFIT_HUB_URL = this.hubUrl;
    if (stored.lean) env.DIFIT_LEAN = stored.lean;
    if (stored.persona) env.DIFIT_PERSONA = stored.persona;
    if (this.engine === 'cursor') env.DIFIT_ENGINE = 'cursor';
    delete env.NODE_ENV;
    const child = spawn(process.execPath, args, {
      cwd: path,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const running: Running = {
      child,
      chat: {
        path,
        state: 'starting',
        ...(stored.sessionId && !options.forkFrom ? { sessionId: stored.sessionId } : {}),
        ...(stored.task ? { task: stored.task } : {}),
      },
      pending: new Set(),
      ready: Promise.resolve(undefined as unknown as HubChat),
    };
    this.running.set(path, running);
    this.onChange(running.chat);

    let output = '';
    running.ready = new Promise<HubChat>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error(`difit did not start in ${path}:\n${output.slice(-2000)}`));
        child.kill();
      }, STARTUP_TIMEOUT_MS);
      const onData = (data: Buffer) => {
        output += data.toString();
        const match = output.match(/server started on (http:\/\/[^\s]+)/);
        if (match && !running.chat.url) {
          clearTimeout(timeout);
          const url = (match[1] ?? '').replace(/\/$/, '');
          this.store.update(path, { port: Number(new URL(url).port) });
          this.update(running, { url, state: 'idle' });
          running.stopStream = this.follow(running, url);
          resolve(running.chat);
        }
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      child.on('exit', (code) => {
        clearTimeout(timeout);
        running.stopStream?.();
        if (this.running.get(path) === running) this.running.delete(path);
        const failed = !running.stopping && code !== 0;
        this.onChange({
          ...this.chat(path),
          ...(failed ? { state: 'error', error: output.slice(-2000) } : {}),
        });
        reject(new Error(`difit exited in ${path} (code ${code}):\n${output.slice(-2000)}`));
      });
    });
    // Callers that do not await still must not see an unhandled rejection.
    running.ready.catch(() => undefined);

    const chat = await running.ready;
    if (options.firstMessage) {
      await postMessage(chat, options.firstMessage);
    }
    return chat;
  }

  async restart(path: string, options: StartOptions): Promise<HubChat> {
    await this.stop(path);
    return this.start(path, options);
  }

  async stop(path: string) {
    const running = this.running.get(path);
    if (!running) return;
    running.stopping = true;
    const exited = new Promise((resolve) => running.child.once('exit', resolve));
    running.child.kill();
    await exited;
  }

  stopAll() {
    for (const running of this.running.values()) {
      running.stopping = true;
      running.child.kill();
    }
  }

  private update(running: Running, patch: Partial<HubChat>) {
    running.chat = { ...running.chat, ...patch };
    this.onChange(running.chat);
  }

  // Mirrors the worktree's chat stream into a one-line state for the sidebar.
  private follow(running: Running, url: string): () => void {
    let buffer = '';
    let lastState: 'idle' | 'running' = 'idle';
    const request = get(`${url}/api/agent/stream`, (response) => {
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        buffer += chunk;
        let index: number;
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const line = buffer.slice(0, index).replace(/^data: /, '');
          buffer = buffer.slice(index + 2);
          try {
            lastState = this.apply(running, JSON.parse(line) as AgentEvent, lastState);
          } catch {
            // Ignore keep-alive comments and partial lines.
          }
        }
      });
    });
    request.on('error', () => undefined);
    return () => request.destroy();
  }

  private apply(
    running: Running,
    event: AgentEvent,
    lastState: 'idle' | 'running',
  ): 'idle' | 'running' {
    let state = lastState;
    switch (event.type) {
      case 'status':
        state = event.state === 'running' ? 'running' : 'idle';
        if (event.sessionId) {
          this.store.update(running.chat.path, { sessionId: event.sessionId });
          if (event.sessionId !== running.chat.sessionId) {
            this.update(running, { sessionId: event.sessionId });
          }
        }
        break;
      case 'permission':
        running.pending.add(event.requestId);
        break;
      case 'permission_resolved':
        running.pending.delete(event.requestId);
        break;
      case 'reset':
        running.pending.clear();
        break;
      case 'result':
        if (this.focused !== running.chat.path) {
          this.update(running, { unread: true });
        }
        break;
      default:
        return lastState;
    }
    const next = running.pending.size > 0 ? 'waiting' : state;
    if (next !== running.chat.state) {
      if (next === 'running') this.store.touch(running.chat.path);
      this.update(running, { state: next });
    }
    return state;
  }

  private async freePortHint(): Promise<number> {
    const used = new Set(
      Object.values(this.store.all())
        .map((stored) => stored.port)
        .filter((port): port is number => typeof port === 'number'),
    );
    let port = FIRST_PORT;
    while (used.has(port)) port += 1;
    return Promise.resolve(port);
  }
}

async function refExists(cwd: string, ref: string): Promise<boolean> {
  try {
    await git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

async function postMessage(chat: HubChat, text: string) {
  if (!chat.url) throw new Error(`difit is not running in ${chat.path}`);
  const response = await fetch(`${chat.url}/api/agent/message`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  if (!response.ok) {
    throw new Error(`Could not send the task to Claude: ${response.status}`);
  }
}
