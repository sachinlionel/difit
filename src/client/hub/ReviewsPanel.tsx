import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

import type { HubReviewPullRequest, HubReviews } from '../../types/hub';
import { openPopup } from '../utils/openPopup';

import { hubRequest, timeAgo } from './hubApi';

const RECENT_DAYS = 30;
const POLL_MS = 5 * 60_000;

// One request shared by the sidebar count and the panel.
let pending: Promise<HubReviews> | null = null;
// `ask`: a new request to the hub (which caches GitHub's answer for a few minutes);
// `refresh`: also ask GitHub again.
function loadReviews(refresh = false, ask = refresh): Promise<HubReviews> {
  if (!pending || ask) {
    const request = hubRequest<HubReviews>('GET', `reviews${refresh ? '?refresh=1' : ''}`);
    pending = request;
    request.catch(() => {
      if (pending === request) pending = null;
    });
  }
  return pending;
}

// PRs requesting a review from you personally, for the sidebar badge.
export function useReviewCount(): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    const update = () =>
      void loadReviews(false, true)
        .then((reviews) => setCount(reviews.mine.length))
        .catch(() => undefined);
    void loadReviews()
      .then((reviews) => setCount(reviews.mine.length))
      .catch(() => undefined);
    const timer = setInterval(update, POLL_MS);
    return () => clearInterval(timer);
  }, []);
  return count;
}

const escapeHtml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// "ml-sagemaker-toolkit#109" from "iceye-ltd/ml-sagemaker-toolkit".
const shortRef = (pr: HubReviewPullRequest) => `${pr.repo.split('/').pop()}#${pr.number}`;

// Copies PRs as links, for pasting into Slack: rich text (the ref is a link, then the title),
// with a plain-text fallback that has the URL spelled out. Several PRs become a bullet list.
async function copyPullRequests(prs: HubReviewPullRequest[]): Promise<void> {
  const html = prs.map(
    (pr) =>
      `<a href="${escapeHtml(pr.url)}">${escapeHtml(shortRef(pr))}</a> ${escapeHtml(pr.title)}`,
  );
  const text = prs.map((pr) => `${pr.title} ${pr.url}`);
  const richHtml =
    prs.length === 1
      ? html.join('')
      : `<ul>${html.map((line) => `<li>${line}</li>`).join('')}</ul>`;
  const plainText = prs.length === 1 ? text.join('') : text.map((line) => `• ${line}`).join('\n');
  if (typeof ClipboardItem !== 'undefined' && navigator.clipboard.write) {
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/html': new Blob([richHtml], { type: 'text/html' }),
          'text/plain': new Blob([plainText], { type: 'text/plain' }),
        }),
      ]);
      return;
    } catch {
      // Fall through to plain text.
    }
  }
  await navigator.clipboard.writeText(plainText);
}

// Shows a tick for a moment after copying.
function useCopied(): [boolean, (prs: HubReviewPullRequest[]) => void] {
  const [copied, setCopied] = useState(false);
  const copy = (prs: HubReviewPullRequest[]) =>
    void copyPullRequests(prs).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  return [copied, copy];
}

// A change you made from this page: marked ready, turned back into a draft, or merged.
type PrChange = 'ready' | 'draft' | 'merged';

function isRecent(pr: HubReviewPullRequest): boolean {
  return Date.now() - Date.parse(pr.updatedAt) < RECENT_DAYS * 24 * 60 * 60 * 1000;
}

export function ReviewsPanel({ onOpenWorktree }: { onOpenWorktree: (path: string) => void }) {
  const [reviews, setReviews] = useState<HubReviews | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showOld, setShowOld] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  // PRs picked with the row checkboxes, by URL, in the order picked.
  const [selected, setSelected] = useState<Map<string, HubReviewPullRequest>>(new Map());
  const [copiedSelection, copySelection] = useCopied();
  const toggleSelected = (pr: HubReviewPullRequest) =>
    setSelected((current) => {
      const next = new Map(current);
      if (next.has(pr.url)) next.delete(pr.url);
      else next.set(pr.url, pr);
      return next;
    });

  const load = useCallback(async (refresh: boolean) => {
    setLoading(true);
    setError(null);
    try {
      setReviews(await loadReviews(refresh));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => void load(false), [load]);

  // What you just did to a PR, by URL, shown until GitHub's search (which lags a few
  // seconds behind) reports the same.
  const [changes, setChanges] = useState<Record<string, PrChange>>({});
  useEffect(() => {
    if (!reviews) return;
    const all = [
      ...(reviews.authored ?? []),
      ...reviews.mine,
      ...reviews.teams.flatMap((team) => team.pullRequests),
      ...(reviews.drafts ?? []),
    ];
    setChanges((current) => {
      const pending = Object.entries(current).filter(([url, change]) => {
        const pr = all.find((candidate) => candidate.url === url);
        return change === 'merged' ? pr !== undefined : pr?.isDraft !== (change === 'draft');
      });
      return pending.length === Object.keys(current).length ? current : Object.fromEntries(pending);
    });
  }, [reviews]);
  const applyChanges = (prs: HubReviewPullRequest[]) =>
    prs.flatMap((pr) => {
      const change = changes[pr.url];
      if (!change) return [pr];
      if (change === 'merged') return [];
      return [{ ...pr, isDraft: change === 'draft' }];
    });
  const visible = (prs: HubReviewPullRequest[]) =>
    applyChanges(showOld ? prs : prs.filter(isRecent));
  const groups = reviews
    ? [
        {
          key: 'authored',
          title: 'Your open PRs',
          subtitle: '',
          prs: reviews.authored ?? [],
          error: reviews.authoredError,
        },
        {
          key: 'mine',
          title: 'Requested from you',
          subtitle: '',
          prs: reviews.mine,
        },
        ...reviews.teams.map((team) => ({
          key: team.slug,
          title: team.name,
          subtitle: team.slug,
          prs: team.pullRequests,
          error: team.error,
        })),
        {
          key: 'drafts',
          title: 'Drafts in your repos',
          subtitle: 'reviewers are asked once marked ready',
          prs: reviews.drafts ?? [],
          error: reviews.draftsError,
        },
      ]
    : [];

  return (
    <div className="h-full overflow-y-auto p-6 text-sm">
      <div className="mb-4 flex max-w-4xl items-center gap-3">
        <h1 className="text-lg font-semibold">Reviews</h1>
        {reviews && (
          <span className="text-xs text-github-text-muted">
            updated {timeAgo(reviews.fetchedAt) || 'now'} ago
          </span>
        )}
        <label className="ml-auto flex items-center gap-1.5 text-xs text-github-text-secondary">
          <input type="checkbox" checked={showOld} onChange={(e) => setShowOld(e.target.checked)} />
          Show PRs idle over {RECENT_DAYS} days
        </label>
        <button
          type="button"
          onClick={() => void load(true)}
          disabled={loading}
          className="flex items-center gap-1 rounded border border-github-border px-2 py-1 text-xs text-github-text-secondary hover:bg-github-bg-tertiary"
        >
          <RefreshCw size={12} className={loading ? 'animate-spin' : ''} /> Check again
        </button>
      </div>
      <p className="mb-4 max-w-4xl text-xs text-github-text-secondary">
        Your own open PRs, then open PRs asking for your review, first you personally, then each
        team or role you belong to, then others&apos; drafts in the repos you have here (GitHub asks
        no one to review a draft). The other groups leave out your own PRs and ones you already
        reviewed.
      </p>

      {selected.size > 0 && (
        <div className="sticky top-0 z-10 mb-4 flex max-w-4xl items-center gap-3 rounded border border-github-accent/60 bg-github-bg-secondary px-4 py-2 text-xs shadow">
          <span className="font-semibold">
            {selected.size} PR{selected.size === 1 ? '' : 's'} selected
          </span>
          <button
            type="button"
            onClick={() => copySelection([...selected.values()])}
            className="flex items-center gap-1 rounded bg-github-accent px-2 py-0.5 font-medium text-white hover:opacity-90"
            title="Copy the selected PRs as a list of links, ready to paste in Slack"
          >
            {copiedSelection ? <Check size={12} /> : <Copy size={12} />}
            {copiedSelection ? 'Copied' : 'Copy links'}
          </button>
          <button
            type="button"
            onClick={() => setSelected(new Map())}
            className="text-github-text-muted hover:text-github-text-secondary"
          >
            Clear
          </button>
        </div>
      )}

      {error && <p className="mb-4 text-xs text-github-danger">{error}</p>}
      {!reviews && loading && (
        <p className="flex items-center gap-2 text-xs text-github-text-muted">
          <Loader2 size={12} className="animate-spin" /> Asking GitHub (one search per team)…
        </p>
      )}

      <div className="max-w-4xl space-y-4">
        {groups.map((group) => {
          const prs = visible(group.prs);
          const hiddenOld = group.prs.length - prs.length;
          const isCollapsed =
            collapsed[group.key] ??
            (group.key !== 'mine' && group.key !== 'authored' && prs.length > 10);
          return (
            <section
              key={group.key}
              className="rounded border border-github-border bg-github-bg-secondary"
            >
              <button
                type="button"
                onClick={() =>
                  setCollapsed((current) => ({
                    ...current,
                    [group.key]: !isCollapsed,
                  }))
                }
                className="flex w-full items-center gap-2 px-4 py-2 text-left"
              >
                {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                <span className="font-semibold">{group.title}</span>
                {group.subtitle && (
                  <span className="text-xs text-github-text-muted">{group.subtitle}</span>
                )}
                <span className="ml-auto rounded-full bg-github-bg-tertiary px-2 text-xs">
                  {prs.length}
                </span>
              </button>
              {!isCollapsed && (
                <ul className="border-t border-github-border">
                  {'error' in group && group.error && (
                    <li className="px-4 py-2 text-xs text-github-danger">{group.error}</li>
                  )}
                  {prs.length === 0 && (
                    <li className="px-4 py-2 text-xs text-github-text-muted">
                      {group.key === 'authored' ? 'None open.' : 'Nothing waiting.'}
                    </li>
                  )}
                  {prs.map((pr) => (
                    <ReviewRow
                      key={pr.url}
                      pr={pr}
                      own={group.key === 'authored'}
                      onOpenWorktree={onOpenWorktree}
                      selected={selected.has(pr.url)}
                      selecting={selected.size > 0}
                      onToggleSelected={() => toggleSelected(pr)}
                      onChanged={(change) => {
                        setChanges((current) => ({ ...current, [pr.url]: change }));
                        // Ask again shortly, once GitHub's search has caught up.
                        setTimeout(() => void load(true), 5_000);
                      }}
                    />
                  ))}
                  {hiddenOld > 0 && (
                    <li className="px-4 py-1.5 text-[11px] text-github-text-muted">
                      {hiddenOld} more idle over {RECENT_DAYS} days
                    </li>
                  )}
                </ul>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}

function ReviewRow({
  pr,
  own = false,
  onOpenWorktree,
  selected,
  selecting,
  onToggleSelected,
  onChanged,
}: {
  pr: HubReviewPullRequest;
  own?: boolean;
  onOpenWorktree: (path: string) => void;
  selected: boolean;
  // Some PR is selected, so every row shows its checkbox.
  selecting: boolean;
  onToggleSelected: () => void;
  // The PR was marked ready or merged, so the list is out of date.
  onChanged: (change: PrChange) => void;
}) {
  const [acting, setActing] = useState<'ready' | 'draft' | 'merge' | null>(null);
  const act = async (action: 'ready' | 'draft' | 'merge') => {
    if (
      action === 'merge' &&
      !window.confirm(`Squash and merge ${pr.repo}#${pr.number}?\n\n${pr.title}`)
    ) {
      return;
    }
    setActing(action);
    setError(null);
    try {
      await hubRequest('POST', 'pr-action', { repo: pr.repo, number: pr.number, action });
      onChanged(action === 'merge' ? 'merged' : action);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setActing(null);
    }
  };
  const [copied, copy] = useCopied();
  const statusLabel = pr.isDraft ? 'Draft' : 'In review';
  const statusClass = pr.isDraft
    ? 'border-github-border text-github-text-muted'
    : 'border-github-accent/60 text-github-accent';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const checkout = async () => {
    setBusy(true);
    setError(null);
    try {
      const { path } = await hubRequest<{ path: string }>('POST', 'review-checkout', {
        repo: pr.repo,
        number: pr.number,
      });
      onOpenWorktree(path);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <li
      className={`group flex items-start gap-3 border-b border-github-border px-4 py-2 last:border-b-0 ${
        selected ? 'bg-github-accent/10' : ''
      }`}
    >
      {/* The PR icon turns into a checkbox on hover, or for every row once one is picked. */}
      <label
        className="mt-0.5 flex h-[14px] w-[14px] shrink-0 cursor-pointer items-center justify-center"
        title="Select to copy several PRs at once"
      >
        <input
          type="checkbox"
          checked={selected}
          onChange={onToggleSelected}
          className={`${selecting ? '' : 'hidden group-hover:block'} cursor-pointer`}
        />
        {!selecting && (
          <GitPullRequest size={14} className="text-github-accent group-hover:hidden" />
        )}
      </label>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-xs font-medium" title={pr.title}>
            {pr.title}
          </span>
        </div>
        <div className="flex items-center gap-1.5 text-[11px] text-github-text-muted">
          <span className="truncate">
            {pr.repo}#{pr.number} by {pr.author}, updated {timeAgo(Date.parse(pr.updatedAt))} ago
          </span>
        </div>
        {error && <div className="text-[11px] text-github-danger">{error}</div>}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {own && !pr.isDraft && (
          <button
            type="button"
            onClick={() => void act('merge')}
            disabled={acting !== null}
            className="rounded border border-github-merged/60 p-1 text-github-merged hover:bg-github-bg-tertiary disabled:opacity-40"
            title="Squash and merge (asks first)"
            aria-label="Squash and merge"
          >
            {acting === 'merge' ? (
              <Loader2 size={11} className="animate-spin" />
            ) : (
              <GitMerge size={11} />
            )}
          </button>
        )}
        <button
          type="button"
          onClick={() => copy([pr])}
          className="rounded border border-github-border p-1 text-github-text-secondary hover:bg-github-bg-tertiary"
          title="Copy link to this PR (with its title), ready to paste in Slack"
          aria-label="Copy PR link"
        >
          {copied ? <Check size={11} className="text-github-accent" /> : <Copy size={11} />}
        </button>
        {/* Status; on your own PRs, clicking it flips draft <-> ready for review. */}
        {own ? (
          <button
            type="button"
            onClick={() => void act(pr.isDraft ? 'ready' : 'draft')}
            disabled={acting !== null}
            className={`flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] leading-tight hover:bg-github-bg-tertiary disabled:opacity-50 ${statusClass}`}
            title={
              pr.isDraft
                ? 'Draft. Click to mark ready for review (asks the reviewers)'
                : 'In review. Click to turn back into a draft'
            }
          >
            {(acting === 'ready' || acting === 'draft') && (
              <Loader2 size={10} className="animate-spin" />
            )}
            {statusLabel}
          </button>
        ) : (
          <span
            className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] leading-tight ${statusClass}`}
            title={pr.isDraft ? 'Draft: no reviewers asked yet' : 'Open and ready for review'}
          >
            {statusLabel}
          </span>
        )}
        <button
          type="button"
          onClick={() => {
            if (!openPopup(pr.url)) window.open(pr.url, '_blank', 'noopener');
          }}
          className="flex items-center gap-1 rounded border border-github-border px-2 py-0.5 text-[11px] text-github-text-secondary hover:bg-github-bg-tertiary"
          title="Open on GitHub"
        >
          <ExternalLink size={11} /> GitHub
        </button>
        <button
          type="button"
          onClick={() => void checkout()}
          disabled={busy || !pr.localPath}
          className="flex items-center gap-1 rounded bg-github-accent px-2 py-0.5 text-[11px] font-medium text-white hover:opacity-90 disabled:opacity-40"
          title={
            pr.localPath
              ? own
                ? "Open this PR's worktree (made if missing) with its diff and chat"
                : 'Check out this PR in its own worktree and open its diff and chat'
              : `No local clone of ${pr.repo}`
          }
        >
          {busy && <Loader2 size={11} className="animate-spin" />}{' '}
          {own ? 'Open in difit' : 'Review in difit'}
        </button>
      </div>
    </li>
  );
}
