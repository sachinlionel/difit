import { ArrowDown, ArrowUp, ExternalLink, Pencil, Plus, Search, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

import type { HubApp } from '../../types/hub';
import { handlePopupLinkClick } from '../utils/openPopup';

import { hubRequest } from './hubApi';

export const OKTA_URL = 'https://id.iceye.com';

// Okta sends X-Frame-Options / frame-ancestors 'self', so it cannot be embedded here; the tab
// opens it in the shared popup instead.
export function AppsPanel() {
  const [apps, setApps] = useState<HubApp[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [query, setQuery] = useState('');
  const [draft, setDraft] = useState<HubApp[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    hubRequest<HubApp[]>('GET', 'apps')
      .then(setApps)
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setLoaded(true));
  }, []);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return apps;
    return apps.filter(
      (app) => app.name.toLowerCase().includes(needle) || app.url.toLowerCase().includes(needle),
    );
  }, [apps, query]);

  const editing = draft !== null;

  const patchDraft = (id: string, patch: Partial<HubApp>) =>
    setDraft((current) =>
      current ? current.map((app) => (app.id === id ? { ...app, ...patch } : app)) : current,
    );

  const move = (index: number, delta: number) =>
    setDraft((current) => {
      if (!current) return current;
      const target = index + delta;
      const item = current[index];
      const other = current[target];
      if (!item || !other) return current;
      const next = [...current];
      next[index] = other;
      next[target] = item;
      return next;
    });

  const save = async () => {
    if (!draft) return;
    setSaving(true);
    setError(null);
    try {
      setApps(await hubRequest<HubApp[]>('POST', 'apps', { apps: draft }));
      setDraft(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="h-full overflow-y-auto p-6 text-sm">
      <div className="mb-4 flex max-w-5xl items-center gap-3">
        <h1 className="text-lg font-semibold">Apps</h1>
        <div className="ml-auto flex items-center gap-2">
          {editing ? (
            <>
              <button
                type="button"
                onClick={() => {
                  setDraft(null);
                  setError(null);
                }}
                className="rounded border border-github-border px-2 py-1 text-xs text-github-text-secondary hover:bg-github-bg-tertiary"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void save()}
                disabled={saving}
                className="rounded bg-github-accent px-2 py-1 text-xs font-semibold text-white disabled:opacity-50"
              >
                Save
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => setDraft(apps.map((app) => ({ ...app })))}
              className="flex items-center gap-1 rounded border border-github-border px-2 py-1 text-xs text-github-text-secondary hover:bg-github-bg-tertiary"
            >
              <Pencil size={12} /> Edit
            </button>
          )}
        </div>
      </div>

      <a
        href={OKTA_URL}
        target="_blank"
        rel="noopener noreferrer"
        onClick={handlePopupLinkClick}
        className="mb-2 flex max-w-5xl items-center gap-3 rounded border border-github-border bg-github-bg-secondary p-4 hover:bg-github-bg-tertiary"
      >
        <Monogram name="id.iceye.com" large />
        <span className="min-w-0 flex-1">
          <span className="block font-semibold">Open id.iceye.com</span>
          <span className="block text-xs text-github-text-secondary">
            Your company app launcher (Okta). It cannot be shown inside the hub, so it opens in the
            shared popup window.
          </span>
        </span>
        <ExternalLink size={14} className="text-github-text-muted" />
      </a>
      <p className="mb-4 max-w-5xl text-xs text-github-text-muted">
        Tiles that only know the Okta dashboard link open id.iceye.com. To pin the direct link, use
        the tile's "..." menu in Okta to copy it, then paste it under Edit.
      </p>

      {error && <p className="mb-3 max-w-5xl text-xs text-github-danger">{error}</p>}

      {editing ? (
        <div className="max-w-5xl space-y-2">
          {draft.map((app, index) => (
            <div
              key={app.id}
              className="flex items-center gap-2 rounded border border-github-border bg-github-bg-secondary p-2"
            >
              <Monogram name={app.name} />
              <input
                value={app.name}
                onChange={(event) => patchDraft(app.id, { name: event.target.value })}
                placeholder="Name"
                aria-label="Name"
                className="w-44 rounded border border-github-border bg-github-bg-primary px-2 py-1"
              />
              <input
                value={app.url}
                onChange={(event) => patchDraft(app.id, { url: event.target.value })}
                placeholder="https://"
                aria-label="URL"
                className="min-w-0 flex-1 rounded border border-github-border bg-github-bg-primary px-2 py-1"
              />
              <IconButton
                label="Move up"
                disabled={index === 0}
                onClick={() => move(index, -1)}
                icon={<ArrowUp size={13} />}
              />
              <IconButton
                label="Move down"
                disabled={index === draft.length - 1}
                onClick={() => move(index, 1)}
                icon={<ArrowDown size={13} />}
              />
              <IconButton
                label="Remove"
                onClick={() => setDraft(draft.filter((other) => other.id !== app.id))}
                icon={<Trash2 size={13} />}
              />
            </div>
          ))}
          <button
            type="button"
            onClick={() =>
              setDraft([...draft, { id: crypto.randomUUID(), name: '', url: 'https://' }])
            }
            className="flex items-center gap-1 rounded border border-dashed border-github-border px-2 py-1 text-xs text-github-text-secondary hover:bg-github-bg-tertiary"
          >
            <Plus size={12} /> Add app
          </button>
        </div>
      ) : (
        <>
          <label className="mb-4 flex max-w-sm items-center gap-1.5 rounded border border-github-border bg-github-bg-primary px-2 py-1.5">
            <Search size={12} className="text-github-text-muted" />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search apps"
              aria-label="Search apps"
              className="w-full bg-transparent outline-none"
            />
          </label>
          <div className="grid max-w-5xl grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4">
            {filtered.map((app) => (
              <a
                key={app.id}
                href={app.url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={handlePopupLinkClick}
                title={app.url}
                className="flex flex-col items-center gap-2 rounded border border-github-border bg-github-bg-secondary p-4 text-center hover:bg-github-bg-tertiary"
              >
                <Monogram name={app.name} large />
                <span className="w-full truncate font-medium">{app.name}</span>
                <span className="w-full truncate text-xs text-github-text-muted">
                  {hostOf(app.url)}
                </span>
              </a>
            ))}
          </div>
          {loaded && filtered.length === 0 && (
            <p className="text-xs text-github-text-muted">
              {apps.length === 0 ? 'No apps pinned yet. Click Edit to add one.' : 'No matches.'}
            </p>
          )}
        </>
      )}
    </div>
  );
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function Monogram({ name, large = false }: { name: string; large?: boolean }) {
  const letter = name.trim().charAt(0).toUpperCase() || '?';
  return (
    <span
      aria-hidden="true"
      className={`flex shrink-0 items-center justify-center rounded-full bg-github-bg-tertiary font-semibold text-github-text-secondary ${
        large ? 'h-10 w-10 text-base' : 'h-7 w-7 text-xs'
      }`}
    >
      {letter}
    </span>
  );
}

function IconButton({
  label,
  icon,
  onClick,
  disabled = false,
}: {
  label: string;
  icon: ReactNode;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className="rounded border border-github-border p-1.5 text-github-text-secondary hover:bg-github-bg-tertiary disabled:opacity-40"
    >
      {icon}
    </button>
  );
}
