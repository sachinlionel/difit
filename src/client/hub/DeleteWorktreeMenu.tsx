import { Loader2, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';

import type { HubWorktreeDeleteCheck, HubWorktreeDeleteResult } from '../../types/hub';

import { hubRequest } from './hubApi';

export function DeleteWorktreeMenu({
  path,
  onClose,
  onDeleted,
}: {
  path: string;
  onClose: () => void;
  onDeleted: (result: HubWorktreeDeleteResult) => void;
}) {
  const [check, setCheck] = useState<HubWorktreeDeleteCheck | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deleteBranch, setDeleteBranch] = useState(false);
  const [deleting, setDeleting] = useState(false);
  // Ticked to give up the unsaved work the check found.
  const [force, setForce] = useState(false);
  const allowed = !!check && (check.canDelete || (!!check.canForce && force));

  useEffect(() => {
    hubRequest<HubWorktreeDeleteCheck>(
      'GET',
      `worktrees/delete-check?path=${encodeURIComponent(path)}`,
    )
      .then(setCheck)
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)));
  }, [path]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && !deleting && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, deleting]);

  const remove = async () => {
    setDeleting(true);
    setError(null);
    try {
      onDeleted(
        await hubRequest<HubWorktreeDeleteResult>('POST', 'worktrees/delete', {
          path,
          deleteBranch,
          force,
        }),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setDeleting(false);
      // The chat was stopped for the delete; bring it back since the worktree stays.
      void hubRequest('POST', 'open', { path }).catch(() => undefined);
    }
  };

  return (
    <>
      <div className="fixed inset-0 z-10" onClick={() => !deleting && onClose()} />
      <div className="absolute right-3 top-full z-20 mt-1 w-[28rem] rounded-md border border-github-border bg-github-bg-secondary p-3 text-xs shadow-xl">
        <div className="mb-2 font-semibold text-github-text-primary">Delete this worktree?</div>
        <div className="mb-1 break-all text-github-text-secondary">{path}</div>
        {check?.branch && (
          <div className="mb-2 text-github-text-secondary">
            Branch <span className="font-mono">{check.branch}</span>
          </div>
        )}
        {!check && !error && (
          <div className="flex items-center gap-2 text-github-text-muted">
            <Loader2 size={12} className="animate-spin" /> Checking for unsaved work…
          </div>
        )}
        {check && !check.canDelete && (
          <p className="mb-2 text-github-danger">{check.reason ?? 'It cannot be deleted.'}</p>
        )}
        {check?.canForce && (
          <label className="mb-2 flex items-center gap-2 font-semibold text-github-danger">
            <input
              type="checkbox"
              checked={force}
              disabled={deleting}
              onChange={(event) => setForce(event.target.checked)}
            />
            Delete anyway and lose that work
          </label>
        )}
        {allowed && (
          <>
            <p className="mb-2 text-github-text-muted">
              Its diff and chat are stopped and the folder is removed with git worktree remove. The
              Claude session stays resumable from a terminal.
            </p>
            {check?.branch && (
              <label className="mb-2 flex items-center gap-2 text-github-text-secondary">
                <input
                  type="checkbox"
                  checked={deleteBranch}
                  disabled={deleting}
                  onChange={(event) => setDeleteBranch(event.target.checked)}
                />
                Also delete branch <span className="font-mono">{check?.branch}</span>
                {force ? ' (even unmerged)' : ' (only if merged)'}
              </label>
            )}
          </>
        )}
        {error && <p className="mb-2 whitespace-pre-wrap text-github-danger">{error}</p>}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={deleting}
            className="rounded border border-github-border px-3 py-1 text-github-text-secondary hover:bg-github-bg-tertiary disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void remove()}
            disabled={deleting || !allowed}
            className="flex items-center gap-1 rounded bg-github-danger px-3 py-1 font-medium text-white hover:opacity-90 disabled:opacity-40"
          >
            {deleting ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}
            {force ? 'Delete anyway' : 'Delete worktree'}
          </button>
        </div>
      </div>
    </>
  );
}
