import { FilePenLine, Loader2, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

// Per-worktree memory (each worktree server is its own origin): the files edited
// here recently, and the file left open, so a reload or revisit starts warm.
const RECENT_EDITED_KEY = 'difit.recentEditedFiles';
export const EDITING_FILE_KEY = 'difit.editingFile';

function readRecentEdits(): string[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(RECENT_EDITED_KEY) ?? '[]');
    return Array.isArray(parsed)
      ? parsed.filter((path): path is string => typeof path === 'string')
      : [];
  } catch {
    return [];
  }
}

export function rememberEditedFile(path: string) {
  try {
    const next = [path, ...readRecentEdits().filter((other) => other !== path)].slice(0, 12);
    window.localStorage.setItem(RECENT_EDITED_KEY, JSON.stringify(next));
  } catch {
    // Private mode or blocked storage: no recents, nothing broken.
  }
}

function isSubsequence(needle: string, haystack: string): boolean {
  let i = 0;
  for (const ch of haystack) {
    if (ch === needle[i]) i++;
    if (i === needle.length) return true;
  }
  return needle.length === 0;
}

// Picks any file in the working tree (not just changed ones) to open in the
// inbuilt editor: substring matches first, then looser in-order matches.
export function EditFilePicker({
  onPick,
  onClose,
}: {
  onPick: (path: string) => void;
  onClose: () => void;
}) {
  const [files, setFiles] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    fetch('/api/working-files')
      .then(async (response) => {
        const data = (await response.json()) as { files?: string[]; error?: string };
        if (!response.ok) throw new Error(data.error ?? `Request failed: ${response.status}`);
        setFiles(data.files ?? []);
      })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)));
  }, []);

  const recent = useMemo(readRecentEdits, []);
  const matches = useMemo(() => {
    const term = query.trim().toLowerCase();
    const all = files ?? [];
    if (!term) {
      const existing = new Set(all);
      const warm = recent.filter((path) => existing.has(path));
      const rest = all.filter((path) => !warm.includes(path));
      return [...warm, ...rest].slice(0, 100);
    }
    const contains: string[] = [];
    const loose: string[] = [];
    for (const path of all) {
      const lower = path.toLowerCase();
      if (lower.includes(term)) contains.push(path);
      else if (isSubsequence(term, lower)) loose.push(path);
      if (contains.length >= 100) break;
    }
    return [...contains, ...loose].slice(0, 100);
  }, [files, query, recent]);
  const recentSet = useMemo(() => new Set(recent), [recent]);

  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 pt-24"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-label="Edit a file"
        className="w-[36rem] max-w-[calc(100vw-2rem)] rounded-lg border border-github-border bg-github-bg-secondary p-3 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2">
          <FilePenLine size={14} className="shrink-0 text-github-text-secondary" />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') onClose();
              else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setActive((value) => Math.min(value + 1, matches.length - 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setActive((value) => Math.max(value - 1, 0));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                const picked = matches[active];
                if (picked) onPick(picked);
              }
            }}
            placeholder="Type a file name to edit (any file in the worktree)"
            className="min-w-0 flex-1 rounded border border-github-border bg-github-bg-primary px-2 py-1.5 text-sm focus:border-github-accent focus:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-github-text-muted hover:bg-github-bg-tertiary hover:text-github-text-primary"
            aria-label="Close"
          >
            <X size={14} />
          </button>
        </div>
        {error && <p className="mt-2 px-1 text-xs text-github-danger">{error}</p>}
        <ul ref={listRef} className="mt-2 max-h-72 overflow-y-auto">
          {files === null && !error && (
            <li className="flex items-center gap-1.5 px-1 py-1 text-xs text-github-text-muted">
              <Loader2 size={12} className="animate-spin" /> Loading files…
            </li>
          )}
          {files !== null && matches.length === 0 && (
            <li className="px-1 py-1 text-xs text-github-text-muted">No matching files.</li>
          )}
          {matches.map((path, index) => (
            <li key={path}>
              <button
                type="button"
                data-active={index === active}
                onClick={() => onPick(path)}
                onMouseEnter={() => setActive(index)}
                className={`flex w-full items-center gap-2 rounded px-2 py-1 text-left font-mono text-xs ${
                  index === active
                    ? 'bg-github-bg-tertiary text-github-text-primary'
                    : 'text-github-text-secondary'
                }`}
              >
                <span className="truncate">{path}</span>
                {!query.trim() && recentSet.has(path) && (
                  <span className="ml-auto shrink-0 rounded border border-github-border px-1 text-[10px] text-github-text-muted">
                    recent
                  </span>
                )}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
