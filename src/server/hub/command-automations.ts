import { spawn } from 'child_process';

import type { HubCommand } from '../../types/hub.js';

import type { HubStore, StoredCommand } from './hub-store.js';

const OUTPUT_TAIL_LINES = 200;
const DEFAULT_TIMEOUT_MS = 30 * 60_000;
// Daily runs skip a command that ran recently, so a hub restart never doubles up.
const DAILY_MIN_GAP_MS = 20 * 60 * 60_000;

function tail(text: string): string {
  return text.split('\n').slice(-OUTPUT_TAIL_LINES).join('\n');
}

// Runs the stored command automations, one at a time each. The commands may use personal login
// sessions (e.g. Instagram), so they never overlap and the daily timer never repeats them early.
export class CommandAutomations {
  private readonly running = new Set<string>();

  constructor(
    private readonly store: HubStore,
    private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
  ) {}

  list(): HubCommand[] {
    return this.store
      .commands()
      .map((entry) => ({ ...entry, running: this.running.has(entry.id) }));
  }

  setDaily(id: string, daily: boolean) {
    this.find(id);
    this.store.updateCommand(id, { daily });
  }

  // Starts a stored command; resolves when it finishes. Throws at once if it is unknown or running.
  start(id: string): Promise<NonNullable<StoredCommand['lastRun']>> {
    const entry = this.find(id);
    if (this.running.has(id)) throw new Error(`${entry.name} is already running`);
    const [file, ...args] = entry.command;
    if (!file) throw new Error(`${entry.name} has no command`);
    this.running.add(id);
    console.log(`Automation started: ${entry.name}`);
    const startedAt = Date.now();

    return new Promise((resolve) => {
      let output = '';
      const finish = (exitCode: number) => {
        this.running.delete(id);
        const lastRun = {
          at: startedAt,
          exitCode,
          durationMs: Date.now() - startedAt,
          outputTail: tail(output),
        };
        this.store.updateCommand(id, { lastRun });
        console.log(
          `Automation finished: ${entry.name} (${exitCode === 0 ? 'ok' : `exit ${exitCode}`}, ${Math.round(lastRun.durationMs / 1000)}s)`,
        );
        resolve(lastRun);
      };
      const child = spawn(file, args, {
        cwd: entry.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: this.timeoutMs,
      });
      const collect = (chunk: Buffer) => {
        // Bounded so a chatty command cannot grow memory without limit.
        output = tail(output + chunk.toString()).slice(-200_000);
      };
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);
      let failedToStart = false;
      child.on('error', (error) => {
        failedToStart = true;
        output += `\n${error.message}`;
        finish(-1);
      });
      child.on('close', (code, signal) => {
        if (failedToStart) return;
        if (signal) output += `\nStopped by ${signal} (timeout is ${this.timeoutMs / 60_000} min)`;
        finish(code ?? -1);
      });
    });
  }

  // Called by the scheduler timer (about once a minute).
  runDaily(now = Date.now()) {
    for (const entry of this.store.commands()) {
      if (this.running.has(entry.id)) continue;
      if (!dueNow(entry, now)) continue;
      void this.start(entry.id);
    }
  }

  private find(id: string): StoredCommand {
    const entry = this.store.commands().find((candidate) => candidate.id === id);
    if (!entry) throw new Error(`No such command automation: ${id}`);
    return entry;
  }
}

// A daily command with `at` runs once per local day, at or after that time (so the hub
// being down over the hour still runs it when it comes back the same day).
export function dueNow(entry: StoredCommand, now: number): boolean {
  if (!entry.daily) return false;
  if (!entry.at) return !entry.lastRun || now - entry.lastRun.at >= DAILY_MIN_GAP_MS;
  const [hours = 0, minutes = 0] = entry.at.split(':').map(Number);
  const due = new Date(now);
  due.setHours(hours, minutes, 0, 0);
  if (now < due.getTime()) return false;
  return (
    !entry.lastRun || new Date(entry.lastRun.at).toDateString() !== new Date(now).toDateString()
  );
}
