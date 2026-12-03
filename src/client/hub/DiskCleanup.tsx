import { Loader2, RefreshCw, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';

import type { HubAutomation, HubDockerPlan, HubLargeFile } from '../../types/hub';

import { hubRequest, timeAgo } from './hubApi';

const MB = 1024 * 1024;

function formatBytes(size: number): string {
  return size >= 1024 * MB
    ? `${(size / (1024 * MB)).toFixed(1)} GB`
    : `${Math.round(size / MB)} MB`;
}

function shortPath(path: string): string {
  return path.replace(/^\/Users\/[^/]+/, '~');
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function useAutomationSettings() {
  const [settings, setSettings] = useState<HubAutomation | null>(null);
  useEffect(() => {
    hubRequest<HubAutomation>('GET', 'automation')
      .then(setSettings)
      .catch(() => undefined);
  }, []);
  const update = async (patch: Partial<HubAutomation>) =>
    setSettings(await hubRequest<HubAutomation>('POST', 'automation', patch));
  return { settings, update };
}

interface ChecklistItem {
  key: string;
  title: string;
  meta: string;
  detail?: string;
}

// A cleanup list: tick items, then one button removes them after a confirm.
function ChecklistCard({
  title,
  description,
  items,
  kept,
  loading,
  error,
  checkedByDefault,
  actionLabel,
  confirmText,
  onRefresh,
  onAction,
}: {
  title: string;
  description: ReactNode;
  items: ChecklistItem[] | null;
  kept?: (ChecklistItem & { reason: string })[];
  loading: boolean;
  error: string | null;
  checkedByDefault: boolean;
  actionLabel: (count: number) => string;
  confirmText: (count: number) => string;
  onRefresh: () => void;
  onAction: (keys: string[]) => Promise<string>;
}) {
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [showKept, setShowKept] = useState(false);

  useEffect(() => {
    setChecked(Object.fromEntries((items ?? []).map((item) => [item.key, checkedByDefault])));
  }, [items, checkedByDefault]);

  const selected = (items ?? []).filter((item) => checked[item.key]);
  const allChecked = !!items && items.length > 0 && selected.length === items.length;

  const act = async () => {
    if (selected.length === 0 || !window.confirm(confirmText(selected.length))) return;
    setBusy(true);
    setActionError(null);
    try {
      setMessage(await onAction(selected.map((item) => item.key)));
    } catch (cause) {
      setActionError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="max-w-4xl rounded border border-github-border bg-github-bg-secondary">
      <header className="space-y-2 border-b border-github-border p-4">
        <h2 className="font-semibold">{title}</h2>
        {description}
      </header>

      <div className="flex items-center gap-2 border-b border-github-border px-4 py-2">
        <label className="flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={allChecked}
            disabled={!items || items.length === 0}
            onChange={(event) =>
              setChecked(
                Object.fromEntries((items ?? []).map((item) => [item.key, event.target.checked])),
              )
            }
          />
          {items ? `${items.length} found` : 'Checking…'}
        </label>
        <button
          type="button"
          onClick={onRefresh}
          disabled={loading}
          className="ml-auto flex items-center gap-1 rounded border border-github-border px-2 py-1 text-xs text-github-text-secondary hover:bg-github-bg-tertiary"
        >
          <RefreshCw size={12} className={loading ? 'animate-spin' : ''} /> Check again
        </button>
        <button
          type="button"
          onClick={() => void act()}
          disabled={busy || selected.length === 0}
          className="flex items-center gap-1 rounded bg-github-danger px-3 py-1 text-xs font-medium text-white hover:opacity-90 disabled:opacity-40"
        >
          {busy ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}
          {actionLabel(selected.length)}
        </button>
      </div>

      {message && <p className="border-b border-github-border px-4 py-2 text-xs">{message}</p>}
      {(error ?? actionError) && (
        <p className="border-b border-github-border px-4 py-2 text-xs text-github-danger">
          {error ?? actionError}
        </p>
      )}
      {loading && !items && (
        <p className="flex items-center gap-2 p-4 text-xs text-github-text-muted">
          <Loader2 size={12} className="animate-spin" /> Checking…
        </p>
      )}
      {items && items.length === 0 && (
        <p className="p-4 text-xs text-github-text-muted">Nothing to remove.</p>
      )}
      <ul className="max-h-96 overflow-y-auto">
        {items?.map((item) => (
          <li key={item.key} className="border-b border-github-border last:border-b-0">
            <label className="flex cursor-pointer items-start gap-3 px-4 py-2 hover:bg-github-bg-tertiary/60">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={!!checked[item.key]}
                onChange={(event) =>
                  setChecked((current) => ({ ...current, [item.key]: event.target.checked }))
                }
              />
              <ItemText item={item} />
            </label>
          </li>
        ))}
      </ul>

      {kept && kept.length > 0 && (
        <div className="border-t border-github-border">
          <button
            type="button"
            onClick={() => setShowKept((value) => !value)}
            className="w-full px-4 py-2 text-left text-xs text-github-text-secondary hover:text-github-text-primary"
          >
            {showKept ? 'Hide' : 'Show'} {kept.length} kept
          </button>
          {showKept && (
            <ul>
              {kept.map((item) => (
                <li key={item.key} className="flex gap-3 border-t border-github-border px-4 py-2">
                  <span className="w-3.5 shrink-0" />
                  <ItemText item={{ ...item, detail: `Kept: ${item.reason}` }} />
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

function ItemText({ item }: { item: ChecklistItem }) {
  return (
    <span className="min-w-0 flex-1">
      <span className="flex items-center gap-2">
        <span className="truncate text-xs font-medium" title={item.title}>
          {item.title}
        </span>
        <span className="shrink-0 text-[11px] text-github-text-muted">{item.meta}</span>
      </span>
      {item.detail && (
        <span className="block truncate text-[11px] text-github-text-muted" title={item.detail}>
          {item.detail}
        </span>
      )}
    </span>
  );
}

function NumberSetting({
  value,
  onChange,
  label,
  width = 'w-14',
}: {
  value: number | undefined;
  onChange: (value: number) => void;
  label: string;
  width?: string;
}) {
  return (
    <input
      type="number"
      min={1}
      value={value ?? ''}
      onChange={(event) => {
        const next = parseInt(event.target.value, 10);
        if (next >= 1) onChange(next);
      }}
      className={`${width} rounded border border-github-border bg-github-bg-primary px-1 text-center`}
      aria-label={label}
    />
  );
}

export function LargeFileCleanup() {
  const { settings, update } = useAutomationSettings();
  const [scan, setScan] = useState<{ files: HubLargeFile[]; roots: string[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setScan(await hubRequest('GET', 'large-files'));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => void load(), [load]);

  const total = scan?.files.reduce((sum, file) => sum + file.size, 0) ?? 0;
  return (
    <ChecklistCard
      title="Large files"
      description={
        <p className="text-xs text-github-text-secondary">
          Files of{' '}
          <NumberSetting
            value={settings?.largeFileMinMb}
            label="Minimum size in MB"
            width="w-16"
            onChange={(largeFileMinMb) => void update({ largeFileMinMb }).then(load)}
          />{' '}
          MB or more in {scan ? scan.roots.map(shortPath).join(', ') : 'your folders'}
          {scan && scan.files.length > 0 && ` (${formatBytes(total)} in all)`}. Skips .git, .pixi,
          node_modules and virtualenvs. Nothing is ticked: pick what you no longer need, it goes to
          the Trash so you can still restore it.
        </p>
      }
      items={
        scan?.files.map((file) => ({
          key: file.path,
          title: file.path.split('/').pop() ?? file.path,
          meta: `${formatBytes(file.size)}, changed ${timeAgo(file.modified)} ago`,
          detail: shortPath(file.path),
        })) ?? null
      }
      loading={loading}
      error={error}
      checkedByDefault={false}
      actionLabel={(count) => `Move ${count} to Trash`}
      confirmText={(count) => `Move ${count} file(s) to the Trash?`}
      onRefresh={() => void load()}
      onAction={async (paths) => {
        const result = await hubRequest<{ trashed: string[]; failed: string[] }>(
          'POST',
          'large-files',
          { paths },
        );
        await load();
        return (
          `Moved ${result.trashed.length} file(s) to the Trash.` +
          (result.failed.length > 0 ? ` Failed: ${result.failed.join('; ')}` : '')
        );
      }}
    />
  );
}

export function DockerCleanup() {
  const { settings, update } = useAutomationSettings();
  const [plan, setPlan] = useState<HubDockerPlan | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setPlan(await hubRequest<HubDockerPlan>('GET', 'docker-images'));
    } catch (cause) {
      setPlan(null);
      setError(errorText(cause));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => void load(), [load]);

  const toItem = (image: HubDockerPlan['remove'][number]) => ({
    key: image.ref,
    title: image.ref,
    meta: `${image.size}, built ${image.ageDays}d ago`,
    ...(image.ref !== image.id ? { detail: image.id } : {}),
  });

  return (
    <ChecklistCard
      title="Docker images"
      description={
        <>
          <p className="text-xs text-github-text-secondary">
            Images built{' '}
            <NumberSetting
              value={settings?.dockerAfterDays}
              label="Image age in days"
              onChange={(dockerAfterDays) => void update({ dockerAfterDays }).then(load)}
            />{' '}
            days ago or more. Images a container still uses are kept. Removed images can be pulled
            or built again.
          </p>
          <label className="flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={settings?.dockerAuto ?? false}
              disabled={!settings}
              onChange={(event) => void update({ dockerAuto: event.target.checked })}
            />
            Run automatically once a day
          </label>
          {settings?.lastDockerCleanup && (
            <p className="text-xs text-github-text-muted">
              Last run {timeAgo(settings.lastDockerCleanup.at)} ago: removed{' '}
              {settings.lastDockerCleanup.removed.length}
              {settings.lastDockerCleanup.failed.length > 0 &&
                `, ${settings.lastDockerCleanup.failed.length} failed`}
            </p>
          )}
        </>
      }
      items={plan?.remove.map(toItem) ?? (error ? [] : null)}
      kept={plan?.kept.map((image) => ({ ...toItem(image), reason: image.reason ?? '' }))}
      loading={loading}
      error={error}
      checkedByDefault
      actionLabel={(count) => `Remove ${count} selected`}
      confirmText={(count) => `Remove ${count} Docker image(s)?`}
      onRefresh={() => void load()}
      onAction={async (refs) => {
        const result = await hubRequest<{ removed: string[]; failed: string[] }>(
          'POST',
          'docker-images',
          { refs },
        );
        await load();
        return (
          `Removed ${result.removed.length} image(s).` +
          (result.failed.length > 0 ? ` Failed: ${result.failed.join('; ')}` : '')
        );
      }}
    />
  );
}
