import { BookOpen, FlaskConical, Loader2, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

import type { HubNotebook, HubNotebookKind } from '../../types/hub';
import { openPopupLater } from '../utils/openPopup';

import { hubRequest, timeAgo } from './hubApi';

interface NotebookList {
  root: string;
  notebooks: HubNotebook[];
}

const TESTING_KINDS: HubNotebookKind[] = ['feat', 'fix', 'bug', 'chore', 'other'];
const KNOWLEDGE_GROUPS: { kind: HubNotebookKind; title: string }[] = [
  { kind: 'knowledge', title: 'Knowledge: how things work' },
  { kind: 'learnings', title: 'Learnings: gotchas and debugging outcomes' },
  { kind: 'scratch', title: 'Scratch' },
];

export function useNotebooks() {
  const [list, setList] = useState<NotebookList | null>(null);
  const [loading, setLoading] = useState(false);
  const load = useCallback(async () => {
    setLoading(true);
    try {
      setList(await hubRequest<NotebookList>('GET', 'notebooks'));
    } catch {
      // Leave the last list.
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => void load(), [load]);
  return { list, loading, reload: load };
}

// Opens a notebook in JupyterLab (in the shared popup window).
export async function openNotebook(path: string): Promise<void> {
  const show = openPopupLater();
  try {
    const { url } = await hubRequest<{ url: string }>('POST', 'notebooks/open', { path });
    show(url);
  } catch (error) {
    show(undefined);
    throw error;
  }
}

// Testing notebooks that belong to a worktree: same repo folder, and its PR number or branch.
export function notebooksFor(
  notebooks: HubNotebook[],
  repoName: string,
  pr: number | undefined,
  branch: string | undefined,
): HubNotebook[] {
  const branchSlug = branch?.split('/').pop();
  return notebooks.filter(
    (notebook) =>
      notebook.repo === repoName &&
      ((pr !== undefined && notebook.pr === pr) || (!!branchSlug && notebook.name === branchSlug)),
  );
}

export function NotebooksPanel() {
  const { list, loading, reload } = useNotebooks();
  const notebooks = list?.notebooks ?? [];
  const testing = notebooks.filter((notebook) => TESTING_KINDS.includes(notebook.kind));
  const repos = [...new Set(testing.map((notebook) => notebook.repo ?? ''))];

  return (
    <div className="h-full overflow-y-auto p-6 text-sm">
      <div className="mb-2 flex max-w-4xl items-center gap-3">
        <h1 className="text-lg font-semibold">Notebooks</h1>
        {list && (
          <span className="text-xs text-github-text-muted">
            {list.root.replace(/^\/Users\/[^/]+/, '~')}
          </span>
        )}
        <button
          type="button"
          onClick={() => void reload()}
          disabled={loading}
          className="ml-auto flex items-center gap-1 rounded border border-github-border px-2 py-1 text-xs text-github-text-secondary hover:bg-github-bg-tertiary"
        >
          <RefreshCw size={12} className={loading ? 'animate-spin' : ''} /> Check again
        </button>
      </div>
      <p className="mb-4 max-w-4xl text-xs text-github-text-secondary">
        Hand-run notebooks for testing PRs and branches, and for building knowledge. Opening one
        uses your running JupyterLab, or starts one. To make a test notebook, open the worktree and
        click Make test notebook; for knowledge, ask any chat to write it up as a learning or
        knowledge notebook.
      </p>

      <div className="max-w-4xl space-y-4">
        <h2 className="flex items-center gap-1.5 font-semibold">
          <FlaskConical size={14} /> Testing
        </h2>
        {list && repos.length === 0 && (
          <p className="text-xs text-github-text-muted">No test notebooks yet.</p>
        )}
        {repos.map((repo) => (
          <NotebookGroup
            key={repo}
            title={repo}
            notebooks={testing.filter((notebook) => notebook.repo === repo)}
            showKind
          />
        ))}

        <h2 className="flex items-center gap-1.5 pt-2 font-semibold">
          <BookOpen size={14} /> Knowledge
        </h2>
        {KNOWLEDGE_GROUPS.map((group) => (
          <NotebookGroup
            key={group.kind}
            title={group.title}
            notebooks={notebooks.filter((notebook) => notebook.kind === group.kind)}
          />
        ))}
      </div>
    </div>
  );
}

function NotebookGroup({
  title,
  notebooks,
  showKind = false,
}: {
  title: string;
  notebooks: HubNotebook[];
  showKind?: boolean;
}) {
  return (
    <section className="rounded border border-github-border bg-github-bg-secondary">
      <header className="flex items-center gap-2 border-b border-github-border px-4 py-2">
        <span className="font-semibold">{title}</span>
        <span className="ml-auto rounded-full bg-github-bg-tertiary px-2 text-xs">
          {notebooks.length}
        </span>
      </header>
      <ul>
        {notebooks.length === 0 && (
          <li className="px-4 py-2 text-xs text-github-text-muted">None yet.</li>
        )}
        {notebooks.map((notebook) => (
          <NotebookRow key={notebook.path} notebook={notebook} showKind={showKind} />
        ))}
      </ul>
    </section>
  );
}

function NotebookRow({ notebook, showKind }: { notebook: HubNotebook; showKind: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <li className="border-b border-github-border last:border-b-0">
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setError(null);
          openNotebook(notebook.path)
            .catch((cause: unknown) =>
              setError(cause instanceof Error ? cause.message : String(cause)),
            )
            .finally(() => setBusy(false));
        }}
        className="flex w-full items-start gap-3 px-4 py-2 text-left hover:bg-github-bg-tertiary/60"
        title={`Open ${notebook.relativePath} in JupyterLab`}
      >
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <span className="truncate text-xs font-medium">{notebook.title ?? notebook.name}</span>
            {showKind && (
              <span className="shrink-0 rounded border border-github-border px-1 text-[10px] text-github-text-muted">
                {notebook.kind}
              </span>
            )}
            {notebook.pr !== undefined && (
              <span className="shrink-0 text-[11px] text-github-text-muted">#{notebook.pr}</span>
            )}
          </span>
          <span className="block truncate text-[11px] text-github-text-muted">
            {notebook.relativePath}, changed {timeAgo(notebook.modified)} ago
          </span>
          {error && <span className="block text-[11px] text-github-danger">{error}</span>}
        </span>
        {busy && <Loader2 size={12} className="mt-1 animate-spin text-github-text-muted" />}
      </button>
    </li>
  );
}
