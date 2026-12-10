import { randomUUID } from 'crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';

import type { LeanLevel } from '../../types/agent.js';
import type { HubApp, HubTodo } from '../../types/hub.js';

// What the hub remembers per worktree, so every chat survives a hub restart.
export interface StoredWorktree {
  sessionId?: string;
  port?: number;
  task?: string;
  // ms epoch of the last time the user opened it or its chat ran.
  lastUsed?: number;
  // Lean mode level of the worktree's chat; absent means off.
  lean?: LeanLevel;
  // Persona of the worktree's chat: a name, "none" or "auto"; absent means auto.
  persona?: string;
}

// Focus fires often; skip writes for use newer than this.
const LAST_USED_THROTTLE_MS = 60_000;

// Settings changed from the hub's Automation tab.
export interface StoredAutomation {
  autoCleanup?: boolean;
  cleanupAfterDays?: number;
  lastCleanup?: { at: number; removed: string[]; failed: string[] };
  largeFileMinMb?: number;
  dockerAuto?: boolean;
  dockerAfterDays?: number;
  lastDockerCleanup?: { at: number; removed: string[]; failed: string[] };
  // Desktop notifications for chats; absent means on.
  notifications?: boolean;
}

// A script the Automation tab can run. Only entries stored here are ever executed.
export interface StoredCommand {
  id: string;
  name: string;
  cwd: string;
  // argv, run without a shell.
  command: string[];
  daily: boolean;
  // Local "HH:MM". A daily command with it runs once per day, at or after this time.
  at?: string;
  lastRun?: { at: number; exitCode: number; durationMs: number; outputTail: string };
}

interface StoredState {
  worktrees: Record<string, StoredWorktree>;
  automation: StoredAutomation;
  todos: HubTodo[];
  commands?: StoredCommand[];
  apps?: HubApp[];
}

const OKTA_DASHBOARD = 'https://id.iceye.com';

// Tiles marked "okta" only know the Okta dashboard; the user pastes the real link from the tile's
// "..." menu in Okta.
function defaultApps(): HubApp[] {
  const entries: [string, string][] = [
    ['id.iceye.com dashboard', OKTA_DASHBOARD],
    ['GitHub', 'https://github.com/iceye-ltd'],
    ['AWS SSO', OKTA_DASHBOARD],
    ['Datadog', OKTA_DASHBOARD],
    ['Jira', OKTA_DASHBOARD],
    ['Confluence', OKTA_DASHBOARD],
    ['Claude', 'https://claude.ai'],
    ['Zoom', 'https://zoom.us'],
    ['1Password', OKTA_DASHBOARD],
    ['Service Desk', OKTA_DASHBOARD],
    ['StatusPage', OKTA_DASHBOARD],
    ['Shared Rancher', OKTA_DASHBOARD],
  ];
  return entries.map(([name, url]) => ({ id: randomUUID(), name, url }));
}

// Validates a user-edited list: names are trimmed and required, URLs must be http or https.
export function sanitizeApps(input: unknown): HubApp[] {
  if (!Array.isArray(input)) throw new Error('apps must be a list');
  return input.map((raw: unknown) => {
    const item = (raw ?? {}) as { id?: unknown; name?: unknown; url?: unknown };
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name) throw new Error('Every app needs a name');
    const url = typeof item.url === 'string' ? item.url.trim() : '';
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`Invalid URL for ${name}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`URL for ${name} must be http or https`);
    }
    const id = typeof item.id === 'string' && item.id ? item.id : randomUUID();
    return { id, name, url: parsed.toString() };
  });
}

function defaultCommands(): StoredCommand[] {
  return [
    {
      id: 'reeltape-spiritual-audio',
      name: 'reeltape: spiritual-audio',
      cwd: join(homedir(), 'old_dev', 'reeltape'),
      command: [
        'uv',
        'run',
        'reeltape',
        'run',
        'https://www.instagram.com/sachinlionel/saved/spiritual-audio/1427309792714930/',
      ],
      daily: false,
    },
  ];
}

function defaultStatePath(): string {
  return process.env.DIFIT_HUB_STATE ?? join(homedir(), '.config', 'difit', 'hub.json');
}

// A routine day runs from 4am to 4am local time, so a routine ticked off just after
// midnight still counts for the evening before (a midnight cut-off made a late-night
// check-in look like a skipped day and broke the streak).
const ROUTINE_DAY_START_HOUR = 4;

// Streaks count routine days, not 24-hour windows.
function dayKey(date: Date): string {
  const shifted = new Date(date);
  shifted.setHours(shifted.getHours() - ROUTINE_DAY_START_HOUR);
  const month = String(shifted.getMonth() + 1).padStart(2, '0');
  const day = String(shifted.getDate()).padStart(2, '0');
  return `${shifted.getFullYear()}-${month}-${day}`;
}

function previousDayKey(date: Date): string {
  const previous = new Date(date);
  previous.setDate(previous.getDate() - 1);
  return dayKey(previous);
}

function cleanTodoText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) throw new Error('Todo text is empty');
  return trimmed;
}

export class HubStore {
  private state: StoredState = { worktrees: {}, automation: {}, todos: [] };

  constructor(private readonly path = defaultStatePath()) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<StoredState>;
      this.state = {
        worktrees: parsed.worktrees ?? {},
        automation: parsed.automation ?? {},
        todos: parsed.todos ?? [],
        ...(parsed.commands ? { commands: parsed.commands } : {}),
        ...(parsed.apps ? { apps: parsed.apps } : {}),
      };
    } catch {
      // First run, or an unreadable file: start empty.
    }
  }

  get(path: string): StoredWorktree {
    return this.state.worktrees[path] ?? {};
  }

  all(): Record<string, StoredWorktree> {
    return this.state.worktrees;
  }

  update(path: string, patch: StoredWorktree) {
    const next = { ...this.get(path), ...patch };
    const current = this.state.worktrees[path];
    if (current && JSON.stringify(current) === JSON.stringify(next)) return;
    this.state.worktrees[path] = next;
    this.save();
  }

  touch(path: string, now = Date.now()) {
    const last = this.state.worktrees[path]?.lastUsed;
    if (last !== undefined && now - last < LAST_USED_THROTTLE_MS) return;
    this.update(path, { lastUsed: now });
  }

  remove(path: string) {
    if (!(path in this.state.worktrees)) return;
    delete this.state.worktrees[path];
    this.save();
  }

  automation(): StoredAutomation {
    return this.state.automation;
  }

  updateAutomation(patch: StoredAutomation) {
    this.state.automation = { ...this.state.automation, ...patch };
    this.save();
  }

  commands(): StoredCommand[] {
    if (!this.state.commands || this.state.commands.length === 0) {
      this.state.commands = defaultCommands();
      this.save();
    }
    return this.state.commands;
  }

  updateCommand(id: string, patch: Partial<Omit<StoredCommand, 'id'>>) {
    this.state.commands = this.commands().map((entry) =>
      entry.id === id ? { ...entry, ...patch } : entry,
    );
    this.save();
  }

  apps(): HubApp[] {
    if (!this.state.apps) {
      this.state.apps = defaultApps();
      this.save();
    }
    return this.state.apps;
  }

  setApps(input: unknown): HubApp[] {
    this.state.apps = sanitizeApps(input);
    this.save();
    return this.state.apps;
  }

  todos(): HubTodo[] {
    return this.state.todos;
  }

  addTodo(
    text: string,
    worktree?: { path: string; label: string },
    extra?: { source?: 'ai'; context?: string; repeat?: 'daily' },
  ): HubTodo {
    const context = extra?.context?.trim().slice(0, 4000);
    const todo: HubTodo = {
      id: randomUUID(),
      text: cleanTodoText(text),
      done: false,
      createdAt: Date.now(),
      ...(worktree ? { worktree } : {}),
      ...(extra?.source ? { source: extra.source } : {}),
      ...(context ? { context } : {}),
      ...(extra?.repeat ? { repeat: extra.repeat } : {}),
    };
    this.state.todos = [todo, ...this.state.todos];
    this.save();
    return todo;
  }

  updateTodo(
    id: string,
    patch: { text?: string; done?: boolean; repeat?: 'daily' | null },
    now = new Date(),
  ): HubTodo {
    const current = this.state.todos.find((todo) => todo.id === id);
    if (!current) throw new Error(`No such todo: ${id}`);
    const next: HubTodo = { ...current };
    if (patch.text !== undefined) next.text = cleanTodoText(patch.text);
    if (patch.repeat !== undefined) {
      // Streak fields stay when repeat is cleared (a misclick must not wipe them);
      // they come back to life if the todo turns daily again.
      if (patch.repeat) next.repeat = patch.repeat;
      else delete next.repeat;
    }
    if (patch.done !== undefined && patch.done !== current.done) {
      next.done = patch.done;
      if (patch.done) {
        next.doneAt = now.getTime();
        if (next.repeat === 'daily' && next.streakDay !== dayKey(now)) {
          next.streak = (next.streakDay === previousDayKey(now) ? (next.streak ?? 0) : 0) + 1;
          next.streakDay = dayKey(now);
          if (next.streak > (next.bestStreak ?? 0)) next.bestStreak = next.streak;
        }
      } else {
        delete next.doneAt;
        // Un-checking the same day takes that day back out of the streak.
        if (next.repeat === 'daily' && next.streakDay === dayKey(now)) {
          const reverted = (next.streak ?? 1) - 1;
          if (reverted > 0) {
            next.streak = reverted;
            next.streakDay = previousDayKey(now);
          } else {
            delete next.streak;
            delete next.streakDay;
          }
        }
      }
    }
    this.state.todos = this.state.todos.map((todo) => (todo.id === id ? next : todo));
    this.save();
    return next;
  }

  // Reopens daily todos finished on an earlier day, so they are back each morning,
  // and ends the streak of any daily todo that skipped a whole day.
  // Returns true when anything changed.
  reopenRepeatingTodos(now = new Date()): boolean {
    const today = dayKey(now);
    const yesterday = previousDayKey(now);
    let changed = false;
    this.state.todos = this.state.todos.map((todo) => {
      if (todo.repeat !== 'daily') return todo;
      const reopen = todo.done && dayKey(new Date(todo.doneAt ?? 0)) < today;
      // Day keys sort lexicographically: a streakDay before yesterday means a missed day.
      const broken = todo.streakDay !== undefined && todo.streakDay < yesterday;
      if (!reopen && !broken) return todo;
      changed = true;
      const next: HubTodo = { ...todo };
      if (reopen) {
        next.done = false;
        delete next.doneAt;
      }
      if (broken) {
        delete next.streak;
        delete next.streakDay;
      }
      return next;
    });
    if (changed) this.save();
    return changed;
  }

  removeTodos(ids: string[]) {
    const before = this.state.todos.length;
    this.state.todos = this.state.todos.filter((todo) => !ids.includes(todo.id));
    if (this.state.todos.length !== before) this.save();
  }

  private save() {
    mkdirSync(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(this.state, null, 2)}\n`);
    renameSync(temporary, this.path);
  }
}
