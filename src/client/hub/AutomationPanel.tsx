import { Loader2, Play, RefreshCw, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

import type { HubAutomation, HubCleanupEntry, HubCleanupPlan, HubCommand } from '../../types/hub';

import { DockerCleanup, LargeFileCleanup } from './DiskCleanup';
import { hubRequest, timeAgo } from './hubApi';

function shortPath(path: string): string {
  return path.replace(/^\/Users\/[^/]+/, '~');
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// The hub's Automation tab: cleanups for worktrees, large files and Docker images.
export function AutomationPanel() {
  return (
    <div className="h-full space-y-6 overflow-y-auto p-6 text-sm">
      <h1 className="text-lg font-semibold">Automation</h1>
      <WorktreeCleanup />
      <LargeFileCleanup />
      <DockerCleanup />
      <CommandsSection />
    </div>
  );
}

const COMMAND_POLL_MS = 3000;

function CommandsSection() {
  const [commands, setCommands] = useState<HubCommand[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const anyRunning = commands?.some((entry) => entry.running) ?? false;

  useEffect(() => {
    hubRequest<HubCommand[]>('GET', 'commands')
      .then(setCommands)
      .catch((cause: unknown) => setError(errorText(cause)));
  }, []);

  useEffect(() => {
    if (!anyRunning) return;
    const timer = setInterval(() => {
      hubRequest<HubCommand[]>('GET', 'commands')
        .then(setCommands)
        .catch((cause: unknown) => setError(errorText(cause)));
    }, COMMAND_POLL_MS);
    return () => clearInterval(timer);
  }, [anyRunning]);

  const post = async (path: string, body: unknown) => {
    setError(null);
    try {
      setCommands(await hubRequest<HubCommand[]>('POST', path, body));
    } catch (cause) {
      setError(errorText(cause));
    }
  };

  return (
    <section className="max-w-4xl rounded border border-github-border bg-github-bg-secondary">
      <header className="space-y-1 border-b border-github-border p-4">
        <h2 className="font-semibold">Commands</h2>
        <p className="text-xs text-github-text-secondary">
          Scripts that run on this machine, one at a time each. Automatic runs happen at most once a
          day.
        </p>
      </header>
      {error && (
        <p className="border-b border-github-border px-4 py-2 text-xs text-github-danger">
          {error}
        </p>
      )}
      <ul>
        {commands?.map((entry) => (
          <li
            key={entry.id}
            className="space-y-2 border-b border-github-border p-4 last:border-b-0"
          >
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <div className="text-xs font-medium">{entry.name}</div>
                <code
                  className="block truncate text-[11px] text-github-text-muted"
                  title={entry.command.join(' ')}
                >
                  {entry.command.join(' ')}
                </code>
                <span className="block text-[11px] text-github-text-muted">
                  in {shortPath(entry.cwd)}
                </span>
              </div>
              <button
                type="button"
                onClick={() => void post('commands/run', { id: entry.id })}
                disabled={entry.running}
                className="flex items-center gap-1 rounded border border-github-border px-3 py-1 text-xs text-github-text-secondary hover:bg-github-bg-tertiary disabled:opacity-60"
              >
                {entry.running ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : (
                  <Play size={12} />
                )}
                {entry.running ? 'Running…' : 'Run now'}
              </button>
            </div>
            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={entry.daily}
                onChange={(event) =>
                  void post('commands/daily', { id: entry.id, daily: event.target.checked })
                }
              />
              Run automatically once a day{entry.at ? ` (at ${entry.at})` : ''}
            </label>
            {entry.lastRun && (
              <div className="text-xs text-github-text-muted">
                Last run {timeAgo(entry.lastRun.at)} ago:{' '}
                <span
                  className={
                    entry.lastRun.exitCode === 0 ? 'text-github-success' : 'text-github-danger'
                  }
                >
                  {entry.lastRun.exitCode === 0 ? 'ok' : `failed (exit ${entry.lastRun.exitCode})`}
                </span>
                , {Math.round(entry.lastRun.durationMs / 1000)}s{' '}
                <button
                  type="button"
                  onClick={() =>
                    setOpen((current) => ({ ...current, [entry.id]: !current[entry.id] }))
                  }
                  className="underline hover:text-github-text-primary"
                >
                  {open[entry.id] ? 'Hide output' : 'Show output'}
                </button>
                {open[entry.id] && (
                  <pre className="mt-2 max-h-64 overflow-auto rounded border border-github-border bg-github-bg-primary p-2 text-[11px] text-github-text-secondary">
                    {entry.lastRun.outputTail || '(no output)'}
                  </pre>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function WorktreeCleanup() {
  const [settings, setSettings] = useState<HubAutomation | null>(null);
  const [plan, setPlan] = useState<HubCleanupPlan | null>(null);
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [showKept, setShowKept] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadPlan = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await hubRequest<HubCleanupPlan>('GET', 'cleanup');
      setPlan(next);
      setChecked(Object.fromEntries(next.remove.map((entry) => [entry.path, true])));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    hubRequest<HubAutomation>('GET', 'automation')
      .then(setSettings)
      .catch((cause: unknown) => setError(errorText(cause)));
    void loadPlan();
  }, [loadPlan]);

  const updateSettings = async (patch: Partial<HubAutomation>) => {
    try {
      setSettings(await hubRequest<HubAutomation>('POST', 'automation', patch));
      if (patch.cleanupAfterDays) await loadPlan();
    } catch (cause) {
      setError(errorText(cause));
    }
  };

  const selected = plan?.remove.filter((entry) => checked[entry.path]) ?? [];
  const remove = async () => {
    if (selected.length === 0) return;
    if (
      !window.confirm(
        `Remove ${selected.length} worktree(s)? Their branches and chats are kept, so you can reopen them later.`,
      )
    ) {
      return;
    }
    setRemoving(true);
    setError(null);
    try {
      const result = await hubRequest<{ removed: HubCleanupEntry[]; failed: HubCleanupEntry[] }>(
        'POST',
        'cleanup',
        { paths: selected.map((entry) => entry.path) },
      );
      setMessage(
        `Removed ${result.removed.length} worktree(s).` +
          (result.failed.length > 0
            ? ` Could not remove ${result.failed.length}: ${result.failed
                .map((entry) => `${shortPath(entry.path)} (${entry.reason ?? ''})`)
                .join('; ')}`
            : ''),
      );
      setSettings(await hubRequest<HubAutomation>('GET', 'automation'));
      await loadPlan();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setRemoving(false);
    }
  };

  const days = settings?.cleanupAfterDays ?? plan?.afterDays ?? 45;
  const allChecked = !!plan && plan.remove.length > 0 && selected.length === plan.remove.length;

  return (
    <section className="max-w-4xl rounded border border-github-border bg-github-bg-secondary">
      <header className="space-y-2 border-b border-github-border p-4">
        <h2 className="font-semibold">Remove old worktrees</h2>
        <p className="text-xs text-github-text-secondary">
          Every worktree that is merged (its PR merged, or its commit is already on the default
          branch), and every worktree nobody touched for{' '}
          <input
            type="number"
            min={1}
            value={days}
            onChange={(event) => {
              const value = parseInt(event.target.value, 10);
              if (value >= 1) void updateSettings({ cleanupAfterDays: value });
            }}
            className="w-14 rounded border border-github-border bg-github-bg-primary px-1 text-center"
            aria-label="Idle days"
          />{' '}
          days. Main checkouts are never removed. Worktrees with uncommitted or untracked files,
          commits not on GitHub, or an open chat are kept. Branches and chats stay, so a removed
          worktree can be reopened from the sidebar.
        </p>
        <label className="flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={settings?.autoCleanup ?? false}
            disabled={!settings}
            onChange={(event) => void updateSettings({ autoCleanup: event.target.checked })}
          />
          Run automatically once a day
        </label>
        {settings?.lastCleanup && (
          <p className="text-xs text-github-text-muted">
            Last run {timeAgo(settings.lastCleanup.at)} ago: removed{' '}
            {settings.lastCleanup.removed.length}
            {settings.lastCleanup.failed.length > 0 &&
              `, ${settings.lastCleanup.failed.length} failed`}
          </p>
        )}
      </header>

      <div className="flex items-center gap-2 border-b border-github-border px-4 py-2">
        <label className="flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={allChecked}
            disabled={!plan || plan.remove.length === 0}
            onChange={(event) =>
              setChecked(
                Object.fromEntries(
                  (plan?.remove ?? []).map((entry) => [entry.path, event.target.checked]),
                ),
              )
            }
          />
          {plan ? `${plan.remove.length} to remove` : 'Checking worktrees…'}
        </label>
        <button
          type="button"
          onClick={() => void loadPlan()}
          disabled={loading}
          className="ml-auto flex items-center gap-1 rounded border border-github-border px-2 py-1 text-xs text-github-text-secondary hover:bg-github-bg-tertiary"
          title="Check again"
        >
          <RefreshCw size={12} className={loading ? 'animate-spin' : ''} /> Check again
        </button>
        <button
          type="button"
          onClick={() => void remove()}
          disabled={removing || selected.length === 0}
          className="flex items-center gap-1 rounded bg-github-danger px-3 py-1 text-xs font-medium text-white hover:opacity-90 disabled:opacity-40"
        >
          {removing ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}
          Remove {selected.length} selected
        </button>
      </div>

      {message && <p className="border-b border-github-border px-4 py-2 text-xs">{message}</p>}
      {error && (
        <p className="border-b border-github-border px-4 py-2 text-xs text-github-danger">
          {error}
        </p>
      )}

      {loading && !plan && (
        <p className="flex items-center gap-2 p-4 text-xs text-github-text-muted">
          <Loader2 size={12} className="animate-spin" /> Checking every worktree (waits for GitHub
          PRs)…
        </p>
      )}
      {plan && plan.remove.length === 0 && (
        <p className="p-4 text-xs text-github-text-muted">Nothing to remove.</p>
      )}
      <ul>
        {plan?.remove.map((entry) => (
          <li key={entry.path} className="border-b border-github-border last:border-b-0">
            <label className="flex cursor-pointer items-start gap-3 px-4 py-2 hover:bg-github-bg-tertiary/60">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={!!checked[entry.path]}
                onChange={(event) =>
                  setChecked((current) => ({ ...current, [entry.path]: event.target.checked }))
                }
              />
              <CleanupEntry entry={entry} />
            </label>
          </li>
        ))}
      </ul>

      {plan && plan.skipped.length > 0 && (
        <div className="border-t border-github-border">
          <button
            type="button"
            onClick={() => setShowKept((value) => !value)}
            className="w-full px-4 py-2 text-left text-xs text-github-text-secondary hover:text-github-text-primary"
          >
            {showKept ? 'Hide' : 'Show'} {plan.skipped.length} kept (would lose work)
          </button>
          {showKept && (
            <ul>
              {plan.skipped.map((entry) => (
                <li key={entry.path} className="flex gap-3 border-t border-github-border px-4 py-2">
                  <span className="w-3.5 shrink-0" />
                  <CleanupEntry entry={entry} />
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

function CleanupEntry({ entry }: { entry: HubCleanupEntry }) {
  return (
    <span className="min-w-0 flex-1">
      <span className="flex items-center gap-2">
        <span className="truncate text-xs font-medium">{entry.branch ?? '(detached)'}</span>
        <span className="shrink-0 text-[11px] text-github-text-muted">{entry.why}</span>
      </span>
      <span className="block truncate text-[11px] text-github-text-muted" title={entry.path}>
        {shortPath(entry.path)}
      </span>
      {entry.reason && (
        <span className="block text-[11px] text-github-warning">Kept: {entry.reason}</span>
      )}
    </span>
  );
}
