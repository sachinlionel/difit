import { Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';

import type { HubSession } from '../../types/hub';

import { hubRequest, timeAgo } from './hubApi';

export function AttachSessionMenu({
  path,
  currentSessionId,
  onClose,
}: {
  path: string;
  currentSessionId?: string;
  onClose: () => void;
}) {
  const [sessions, setSessions] = useState<HubSession[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attaching, setAttaching] = useState<string | null>(null);

  useEffect(() => {
    hubRequest<HubSession[]>('GET', `sessions?path=${encodeURIComponent(path)}`)
      .then(setSessions)
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)));
  }, [path]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const attach = async (sessionId: string) => {
    setAttaching(sessionId);
    try {
      await hubRequest('POST', 'attach', { path, sessionId });
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setAttaching(null);
    }
  };

  return (
    <>
      <div className="fixed inset-0 z-10" onClick={onClose} />
      <div className="absolute right-3 top-full z-20 mt-1 w-[28rem] rounded-md border border-github-border bg-github-bg-secondary shadow-xl">
        <div className="border-b border-github-border px-3 py-2 text-xs text-github-text-secondary">
          Continue a Claude Code session from this worktree. The chat continues a copy, so a
          terminal still using the original is not disturbed.
        </div>
        <ul className="max-h-80 overflow-y-auto py-1">
          {!sessions && !error && (
            <li className="flex items-center gap-2 px-3 py-2 text-xs text-github-text-muted">
              <Loader2 size={12} className="animate-spin" /> Looking for sessions…
            </li>
          )}
          {error && <li className="px-3 py-2 text-xs text-github-danger">{error}</li>}
          {sessions?.length === 0 && (
            <li className="px-3 py-2 text-xs text-github-text-muted">
              No Claude Code sessions ran in this worktree.
            </li>
          )}
          {sessions?.map((session) => (
            <li key={session.sessionId}>
              <button
                type="button"
                disabled={!!attaching}
                onClick={() => void attach(session.sessionId)}
                className="flex w-full items-start gap-2 px-3 py-1.5 text-left hover:bg-github-bg-tertiary disabled:opacity-50"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs text-github-text-primary">
                    {session.summary || session.sessionId}
                  </span>
                  <span className="block truncate text-[11px] text-github-text-muted">
                    {session.gitBranch ? `${session.gitBranch} · ` : ''}
                    {session.sessionId.slice(0, 8)}
                    {session.sessionId === currentSessionId ? ' · this chat' : ''}
                  </span>
                </span>
                <span className="shrink-0 text-[11px] text-github-text-muted">
                  {attaching === session.sessionId ? (
                    <Loader2 size={12} className="animate-spin" />
                  ) : (
                    timeAgo(session.lastModified)
                  )}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}
