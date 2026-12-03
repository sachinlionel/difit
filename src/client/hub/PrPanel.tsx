import {
  CheckCircle2,
  Circle,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  Loader2,
  MessageSquare,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

import type { HubPrCheck, HubPrTimelineEntry, HubPrView } from '../../types/hub';
import { CommentBodyRenderer } from '../components/CommentBodyRenderer';

import { hubRequest, timeAgo } from './hubApi';

const STATE_STYLES: Record<string, string> = {
  OPEN: 'border-github-accent/60 text-github-accent',
  DRAFT: 'border-github-border text-github-text-secondary',
  MERGED: 'border-github-merged/60 text-github-merged',
  CLOSED: 'border-github-danger/60 text-github-danger',
};

const REVIEW_STATES: Record<string, { label: string; className: string }> = {
  APPROVED: { label: 'approved', className: 'text-github-accent' },
  CHANGES_REQUESTED: { label: 'requested changes', className: 'text-github-danger' },
  COMMENTED: { label: 'reviewed', className: 'text-github-text-secondary' },
  DISMISSED: { label: 'review dismissed', className: 'text-github-text-muted' },
};

// What stands between this PR and merging; empty means ready.
function blockers(pr: HubPrView): string[] {
  const list: string[] = [];
  if (pr.isDraft) list.push('still a draft');
  const failed = pr.checks.filter((check) =>
    ['failure', 'error', 'timed_out'].includes(check.status),
  ).length;
  const running = pr.checks.filter((check) =>
    ['pending', 'in_progress', 'queued'].includes(check.status),
  ).length;
  if (failed) list.push(`${failed} check${failed > 1 ? 's' : ''} failing`);
  if (running) list.push(`${running} check${running > 1 ? 's' : ''} still running`);
  if (pr.reviewDecision === 'CHANGES_REQUESTED') list.push('changes requested');
  if (pr.reviewDecision === 'REVIEW_REQUIRED') list.push('review required');
  if (pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY') {
    list.push('conflicts with the base branch');
  }
  if (pr.mergeStateStatus === 'BEHIND') list.push('behind the base branch');
  return list;
}

function CheckIcon({ status }: { status: string }) {
  if (status === 'success') return <CheckCircle2 size={13} className="text-github-accent" />;
  if (status === 'failure' || status === 'error' || status === 'timed_out') {
    return <XCircle size={13} className="text-github-danger" />;
  }
  if (status === 'in_progress' || status === 'pending' || status === 'queued') {
    return <Loader2 size={13} className="animate-spin text-github-warning" />;
  }
  return <Circle size={13} className="text-github-text-muted" />;
}

function Checks({ checks }: { checks: HubPrCheck[] }) {
  const failed = checks.filter((check) =>
    ['failure', 'error', 'timed_out'].includes(check.status),
  ).length;
  const [expanded, setExpanded] = useState(failed > 0);
  const passed = checks.filter((check) => check.status === 'success').length;
  return (
    <section className="rounded-lg border border-github-border bg-github-bg-secondary">
      <button
        type="button"
        onClick={() => setExpanded((value) => !value)}
        aria-expanded={expanded}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs"
      >
        {failed > 0 ? (
          <XCircle size={14} className="text-github-danger" />
        ) : passed === checks.length ? (
          <CheckCircle2 size={14} className="text-github-accent" />
        ) : (
          <Loader2 size={14} className="animate-spin text-github-warning" />
        )}
        <span className="font-semibold">
          Checks: {passed}/{checks.length} passed{failed > 0 ? `, ${failed} failed` : ''}
        </span>
        <span className="ml-auto text-github-text-muted">{expanded ? 'hide' : 'show'}</span>
      </button>
      {expanded && (
        <ul className="border-t border-github-border px-3 py-1.5">
          {checks.map((check, index) => (
            <li key={index} className="flex items-center gap-2 py-0.5 text-xs">
              <CheckIcon status={check.status} />
              {check.url ? (
                <a
                  href={check.url}
                  target="_blank"
                  rel="noreferrer"
                  className="truncate hover:underline"
                >
                  {check.name}
                </a>
              ) : (
                <span className="truncate">{check.name}</span>
              )}
              <span className="ml-auto shrink-0 text-github-text-muted">{check.status}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function isBot(author: string): boolean {
  return author === 'github-actions' || author.endsWith('[bot]') || author.endsWith('-bot');
}

function TimelineEntry({ entry }: { entry: HubPrTimelineEntry }) {
  const review = entry.reviewState ? REVIEW_STATES[entry.reviewState] : undefined;
  // Bot comments (coverage tables, deploy reports) drown out the humans; fold them to a line.
  const [expanded, setExpanded] = useState(!isBot(entry.author));
  if (!expanded) {
    const preview =
      entry.body
        .replace(/<!--[\s\S]*?-->/g, '')
        .trim()
        .split('\n')[0] ?? '';
    return (
      <button
        type="button"
        onClick={() => setExpanded(true)}
        className="flex w-full items-center gap-2 rounded-lg border border-github-border/60 px-3 py-1 text-left text-xs text-github-text-muted hover:bg-github-bg-secondary"
        title="Show this bot comment"
      >
        <MessageSquare size={11} />
        <span className="shrink-0">{entry.author}</span>
        <span className="min-w-0 truncate">{preview}</span>
        <span className="ml-auto shrink-0">{timeAgo(Date.parse(entry.at))} ago</span>
      </button>
    );
  }
  return (
    <article className="rounded-lg border border-github-border bg-github-bg-secondary">
      <header className="flex items-center gap-2 border-b border-github-border px-3 py-1.5 text-xs">
        <MessageSquare size={12} className="text-github-text-muted" />
        <span className="font-semibold">{entry.author}</span>
        <span className={review?.className ?? 'text-github-text-muted'}>
          {review?.label ?? 'commented'}
        </span>
        <span className="ml-auto text-github-text-muted">{timeAgo(Date.parse(entry.at))} ago</span>
        {isBot(entry.author) && (
          <button
            type="button"
            onClick={() => setExpanded(false)}
            className="rounded px-1 text-github-text-muted hover:text-github-text-primary"
          >
            fold
          </button>
        )}
      </header>
      {entry.body.trim() ? (
        <div className="px-3 py-2">
          <CommentBodyRenderer body={entry.body} />
        </div>
      ) : (
        <p className="px-3 py-1.5 text-xs text-github-text-muted italic">No comment.</p>
      )}
    </article>
  );
}

// The PR conversation rendered inside the hub (GitHub cannot be iframed), like the
// Notebook pane: description, reviews and comments, checks, all fetched live via gh.
export function PrPanel({ path }: { path: string }) {
  const [pr, setPr] = useState<HubPrView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const [acting, setActing] = useState<'merge' | 'update' | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setPr(await hubRequest<HubPrView>('GET', `pr?path=${encodeURIComponent(path)}`));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (kind: 'merge' | 'update') => {
    setActing(kind);
    setError(null);
    try {
      await hubRequest('POST', kind === 'merge' ? 'pr/merge' : 'pr/update-branch', { path });
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setActing(null);
    }
  };

  if (!pr) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-github-text-secondary">
        {error ? (
          <div className="flex flex-col items-center gap-2">
            <p className="max-w-xl text-center text-github-danger">{error}</p>
            <button
              type="button"
              onClick={() => void load()}
              className="rounded border border-github-border px-2 py-0.5 text-xs hover:bg-github-bg-tertiary"
            >
              Retry
            </button>
          </div>
        ) : (
          <span className="flex items-center gap-2">
            <Loader2 size={14} className="animate-spin" /> Loading pull request…
          </span>
        )}
      </div>
    );
  }

  const state = pr.state === 'OPEN' && pr.isDraft ? 'DRAFT' : pr.state;
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex max-w-3xl flex-col gap-3 px-4 py-4">
        <header className="flex flex-col gap-1.5">
          <div className="flex items-start gap-2">
            <h1 className="min-w-0 text-base leading-snug font-semibold">
              {pr.title} <span className="font-normal text-github-text-muted">#{pr.number}</span>
            </h1>
            <span className="ml-auto flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => void load()}
                disabled={loading}
                className="rounded border border-github-border p-1 text-github-text-secondary hover:bg-github-bg-tertiary disabled:opacity-50"
                title="Refresh from GitHub"
                aria-label="Refresh pull request"
              >
                <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
              </button>
              <a
                href={pr.url}
                target="_blank"
                rel="noreferrer"
                className="flex items-center gap-1 rounded border border-github-border px-2 py-0.5 text-xs text-github-text-secondary hover:bg-github-bg-tertiary"
                title="Open on GitHub"
              >
                <ExternalLink size={11} /> GitHub
              </a>
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-github-text-muted">
            <span
              className={`flex items-center gap-1 rounded-full border px-2 py-0.5 font-medium ${STATE_STYLES[state] ?? ''}`}
            >
              <GitPullRequest size={11} />
              {state.toLowerCase()}
            </span>
            {pr.reviewDecision && (
              <span
                className={
                  pr.reviewDecision === 'APPROVED'
                    ? 'text-github-accent'
                    : pr.reviewDecision === 'CHANGES_REQUESTED'
                      ? 'text-github-danger'
                      : ''
                }
              >
                {pr.reviewDecision.toLowerCase().replace('_', ' ')}
              </span>
            )}
            <span>
              {pr.author} wants to merge <code className="font-mono">{pr.headRefName}</code> into{' '}
              <code className="font-mono">{pr.baseRefName}</code>
            </span>
            <span>
              <span className="text-github-accent">+{pr.additions}</span>{' '}
              <span className="text-github-danger">-{pr.deletions}</span> in {pr.changedFiles} files
            </span>
            {pr.labels.map((label) => (
              <span key={label} className="rounded-full border border-github-border px-1.5">
                {label}
              </span>
            ))}
          </div>
        </header>

        {(() => {
          if (pr.state !== 'OPEN') return null;
          const blocking = blockers(pr);
          const ready = blocking.length === 0;
          return (
            <section
              className={`flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-xs ${
                ready
                  ? 'border-github-accent/50 bg-[color-mix(in_srgb,var(--color-github-accent)_8%,transparent)]'
                  : 'border-github-warning/50 bg-[color-mix(in_srgb,var(--color-github-warning)_8%,transparent)]'
              }`}
            >
              {ready ? (
                <span className="flex items-center gap-1.5 font-semibold text-github-accent">
                  <CheckCircle2 size={14} /> Ready to merge
                </span>
              ) : (
                <span className="min-w-0 font-medium text-github-warning">
                  Not ready: {blocking.join(', ')}
                </span>
              )}
              <span className="ml-auto flex shrink-0 items-center gap-1.5">
                {pr.mergeStateStatus === 'BEHIND' && (
                  <button
                    type="button"
                    disabled={acting !== null}
                    onClick={() => void act('update')}
                    className="flex items-center gap-1 rounded border border-github-border px-2 py-0.5 text-github-text-secondary hover:bg-github-bg-tertiary disabled:opacity-50"
                    title={`Merge ${pr.baseRefName} into ${pr.headRefName} on GitHub`}
                  >
                    {acting === 'update' && <Loader2 size={11} className="animate-spin" />}
                    Update branch
                  </button>
                )}
                <button
                  type="button"
                  disabled={acting !== null}
                  onClick={() => {
                    const warning = ready
                      ? ''
                      : `\n\nNot ready: ${blocking.join(', ')}. GitHub may refuse.`;
                    if (
                      window.confirm(
                        `Squash-merge PR #${pr.number} into ${pr.baseRefName}?${warning}`,
                      )
                    ) {
                      void act('merge');
                    }
                  }}
                  className={`flex items-center gap-1 rounded border px-2 py-0.5 font-semibold disabled:opacity-50 ${
                    ready
                      ? 'border-github-accent bg-github-accent text-white hover:opacity-90'
                      : 'border-github-border text-github-text-secondary hover:bg-github-bg-tertiary'
                  }`}
                  title={`gh pr merge --squash (the ${pr.headRefName} branch is kept)`}
                >
                  {acting === 'merge' ? (
                    <Loader2 size={12} className="animate-spin" />
                  ) : (
                    <GitMerge size={12} />
                  )}
                  Squash & merge
                </button>
              </span>
            </section>
          );
        })()}
        {error && <p className="text-xs text-github-danger">{error}</p>}

        {pr.checks.length > 0 && <Checks checks={pr.checks} />}

        <section className="rounded-lg border border-github-border bg-github-bg-secondary">
          <header className="flex items-center gap-2 border-b border-github-border px-3 py-1.5 text-xs">
            <span className="font-semibold">{pr.author}</span>
            <span className="text-github-text-muted">
              opened {timeAgo(Date.parse(pr.createdAt))} ago
            </span>
          </header>
          <div className="px-3 py-2">
            {pr.body.trim() ? (
              <CommentBodyRenderer body={pr.body} />
            ) : (
              <p className="text-xs text-github-text-muted italic">No description.</p>
            )}
          </div>
        </section>

        {pr.timeline.map((entry, index) => (
          <TimelineEntry key={index} entry={entry} />
        ))}
        {pr.timeline.length === 0 && (
          <p className="py-2 text-center text-xs text-github-text-muted">
            No reviews or comments yet.
          </p>
        )}
      </div>
    </div>
  );
}
