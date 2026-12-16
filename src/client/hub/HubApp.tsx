import {
  Bell,
  BellOff,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Database,
  ExternalLink,
  Eye,
  FlaskConical,
  Leaf,
  FolderGit2,
  GitPullRequest,
  Moon,
  Dot,
  History,
  Pin,
  LayoutGrid,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Square,
  SquarePen,
  Sun,
  Timer,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type {
  HubBranchPullRequest,
  HubChat,
  HubPullRequest,
  HubRepo,
  HubSnapshot,
  HubWorktree,
  HubWorktreeDeleteResult,
} from '../../types/hub';

import { Tooltip } from '../components/Tooltip';
import { openPopup } from '../utils/openPopup';

import { AppsPanel, OKTA_URL } from './AppsPanel';
import { AttachSessionMenu } from './AttachSessionMenu';
import { AutomationPanel } from './AutomationPanel';
import { DeleteWorktreeMenu } from './DeleteWorktreeMenu';
import { NotebooksPanel, notebooksFor, openNotebook, useNotebooks } from './NotebooksPanel';
import { ReviewsPanel, useReviewCount } from './ReviewsPanel';
import { chatDot, hubRequest, timeAgo, useHubAppearance, useHubSnapshot } from './hubApi';
import { NewTaskDialog } from './NewTaskDialog';
import { PostgresPanel } from './PostgresPanel';
import { PrPanel } from './PrPanel';
import { TodosBanner, TodosPopover, useTodos, useTodosWindow } from './TodosPopover';

type Panel = 'automation' | 'reviews' | 'notebooks' | 'apps' | 'postgres';
const PANELS: Panel[] = ['automation', 'reviews', 'notebooks', 'apps', 'postgres'];

interface NotebookView {
  path: string;
  url: string;
  showing: boolean;
}

const RECENT_WORKTREES = 5;
// Worktree views kept mounted, so switching back is instant and their chats stay connected.
const MAX_MOUNTED = 8;

function readStorage<T>(key: string, fallback: T): T {
  try {
    const value = window.localStorage.getItem(key);
    return value ? (JSON.parse(value) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeStorage(key: string, value: unknown) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage errors (private mode etc.).
  }
}

// Checkouts under the /tmp/hub scratch convention: deliberately created and short-lived,
// so they stay visible in the sidebar even while detached and chat-less.
function isScratchPath(path: string): boolean {
  return /^(\/private)?\/tmp\/hub\//.test(path);
}

function worktreeLabel(worktree: HubWorktree): string {
  return worktree.branch ?? `${worktree.path.split('/').pop()} (detached)`;
}

// The kind of change a branch or PR title names (feat/x, "fix(scope): x"), coloured so
// rows can be told apart at a glance.
const CHANGE_KINDS: Record<string, string> = {
  feat: 'text-github-success',
  fix: 'text-github-danger',
  bug: 'text-github-danger',
  hotfix: 'text-github-danger',
  chore: 'text-github-text-muted',
  ci: 'text-github-text-muted',
  build: 'text-github-text-muted',
  deps: 'text-github-text-muted',
  refactor: 'text-github-merged',
  test: 'text-github-info',
  docs: 'text-github-info',
  perf: 'text-github-warning',
};

const TITLE_PREFIX = /^(\w+)(\([^)]*\))?!?:\s*/;

// "feat/mlflow-internal-proxy" -> kind "feat", rest "mlflow-internal-proxy".
function splitBranch(branch: string): { kind?: string; rest: string } {
  const slash = branch.indexOf('/');
  const prefix = slash > 0 ? branch.slice(0, slash).toLowerCase() : '';
  return prefix in CHANGE_KINDS
    ? { kind: prefix, rest: branch.slice(slash + 1) }
    : { rest: branch };
}

// What a row is about, in words: the PR title, else the chat's task, else the branch
// name spelled out. The kind comes from the branch, else the PR title's prefix.
function worktreeHeading(worktree: HubWorktree, task?: string): { kind?: string; title: string } {
  const branch = worktree.branch ? splitBranch(worktree.branch) : undefined;
  let kind = branch?.kind;
  let title: string | undefined;
  if (worktree.pr?.title) {
    const match = TITLE_PREFIX.exec(worktree.pr.title);
    const titleKind = match?.[1]?.toLowerCase();
    if (match && titleKind && titleKind in CHANGE_KINDS) {
      kind ??= titleKind;
      title = worktree.pr.title.slice(match[0].length);
    } else {
      title = worktree.pr.title;
    }
  }
  title ||= task?.trim() || branch?.rest.replace(/[-_/]+/g, ' ') || worktreeLabel(worktree);
  return { kind, title: title.charAt(0).toUpperCase() + title.slice(1) };
}

function KindTag({ kind }: { kind?: string }) {
  if (!kind) return null;
  return (
    <span
      className={`mr-1 text-[10px] font-semibold uppercase tracking-wide ${CHANGE_KINDS[kind] ?? ''}`}
    >
      {kind}
    </span>
  );
}

// Latest of: opened in the hub, chat ran, git/file activity.
function lastUsedAt(worktree: HubWorktree): number {
  return Math.max(worktree.lastUsed ?? 0, worktree.lastActivity);
}

function hasChat(chat: HubChat | undefined): boolean {
  return !!chat && (chat.state !== 'stopped' || !!chat.sessionId);
}

function findWorktree(snapshot: HubSnapshot | null, path: string | null) {
  if (!snapshot || !path) return undefined;
  for (const repo of snapshot.repos) {
    const worktree = repo.worktrees.find((candidate) => candidate.path === path);
    if (worktree) return { repo, worktree };
  }
  return undefined;
}

export function HubApp() {
  const { snapshot, connected, todos: liveTodos, selectRequest } = useHubSnapshot();
  const { colorVision, theme, setColorVision, setTheme } = useHubAppearance();
  const redTint = colorVision === 'redTint';
  const reviewCount = useReviewCount();
  const todos = useTodos(liveTodos);
  const todosWindow = useTodosWindow();
  const [selected, setSelected] = useState<string | null>(() =>
    readStorage<string | null>('difit.hub.selected', null),
  );
  const [mounted, setMounted] = useState<string[]>([]);
  const [filter, setFilter] = useState('');
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() =>
    readStorage('difit.hub.collapsed', {}),
  );
  // Worktree paths pinned to the top of the sidebar, in the order they were pinned.
  const [pinned, setPinned] = useState<string[]>(() => readStorage('difit.hub.pinned', []));
  const togglePin = useCallback((path: string) => {
    setPinned((current) =>
      current.includes(path) ? current.filter((item) => item !== path) : [...current, path],
    );
  }, []);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [showNewTask, setShowNewTask] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const [deletedNote, setDeletedNote] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // A full-width panel shown instead of a worktree.
  const [panel, setPanel] = useState<Panel | null>(() => {
    const stored = readStorage<Panel | null>('difit.hub.panel', null);
    return stored && PANELS.includes(stored) ? stored : null;
  });
  const showPanel = panel !== null;
  // Per worktree: the notebook shown in place of the diff (the diff and chat stay loaded).
  const [notebookViews, setNotebookViews] = useState<Record<string, NotebookView>>({});
  const showNotebook = async (worktreePath: string, notebookPath: string) => {
    const current = notebookViews[worktreePath];
    if (current?.path === notebookPath) {
      setNotebookViews((views) => ({ ...views, [worktreePath]: { ...current, showing: true } }));
      return;
    }
    const { url } = await hubRequest<{ url: string }>('POST', 'notebooks/embed', {
      path: notebookPath,
    });
    setNotebookViews((views) => ({
      ...views,
      [worktreePath]: { path: notebookPath, url, showing: true },
    }));
    setPrShowing((current) => ({ ...current, [worktreePath]: false }));
  };
  // Per worktree: the PR pane shown in place of the diff (mutually exclusive with the notebook).
  const [prShowing, setPrShowing] = useState<Record<string, boolean>>({});
  const showPr = (worktreePath: string) => {
    setPrShowing((current) => ({ ...current, [worktreePath]: true }));
    setNotebookViews((views) => {
      const current = views[worktreePath];
      return current ? { ...views, [worktreePath]: { ...current, showing: false } } : views;
    });
  };
  const showDiff = (worktreePath: string) => {
    setPrShowing((current) => ({ ...current, [worktreePath]: false }));
    setNotebookViews((views) => {
      const current = views[worktreePath];
      return current ? { ...views, [worktreePath]: { ...current, showing: false } } : views;
    });
  };

  useEffect(() => writeStorage('difit.hub.selected', selected), [selected]);
  useEffect(() => writeStorage('difit.hub.collapsed', collapsed), [collapsed]);
  useEffect(() => writeStorage('difit.hub.pinned', pinned), [pinned]);
  useEffect(() => writeStorage('difit.hub.panel', panel), [panel]);

  const select = useCallback((path: string) => {
    setSelected(path);
    setPanel(null);
    setOpenError(null);
    setMounted((current) =>
      [path, ...current.filter((item) => item !== path)].slice(0, MAX_MOUNTED),
    );
    setDeletedNote(null);
  }, []);

  const onDeleted = (result: HubWorktreeDeleteResult) => {
    setSelected((current) => (current === result.path ? null : current));
    setMounted((current) => current.filter((item) => item !== result.path));
    setPinned((current) => current.filter((item) => item !== result.path));
    setOpenError(null);
    setDeletedNote(
      `Deleted ${result.path}` +
        (result.branchDeleted ? ` and branch ${result.branch ?? ''}.` : '.') +
        (result.branchError ? ` Branch ${result.branch ?? ''} kept: ${result.branchError}` : ''),
    );
  };

  // Start (or reconnect to) the selected worktree's difit server.
  const selectedChat = selected ? snapshot?.chats[selected] : undefined;
  const selectedFound = findWorktree(snapshot, selected);
  useEffect(() => {
    if (!selected || !selectedFound) return;
    if (!mounted.includes(selected)) {
      setMounted((current) => [selected, ...current].slice(0, MAX_MOUNTED));
    }
    if (!selectedChat || selectedChat.state === 'stopped') {
      hubRequest('POST', 'open', { path: selected }).catch((error: unknown) =>
        setOpenError(error instanceof Error ? error.message : String(error)),
      );
    } else {
      void hubRequest('POST', 'focus', { path: selected });
    }
    // Only react to selection and to the server stopping, not every status change.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, !!selectedFound, selectedChat?.state === 'stopped']);

  const refresh = async () => {
    setRefreshing(true);
    try {
      await hubRequest('POST', 'refresh');
    } finally {
      setRefreshing(false);
    }
  };

  const query = filter.trim().toLowerCase();
  const repos = useMemo(() => {
    if (!snapshot) return [];
    return snapshot.repos
      .map((repo) => {
        const matchesRepo = !query || repo.name.toLowerCase().includes(query);
        const worktrees = repo.worktrees
          .filter(
            (worktree) =>
              matchesRepo ||
              worktreeLabel(worktree).toLowerCase().includes(query) ||
              (worktree.pr?.title ?? '').toLowerCase().includes(query) ||
              (!!worktree.pr && `#${worktree.pr.number}`.includes(query.replace(/^#?/, '#'))) ||
              (snapshot.chats[worktree.path]?.task ?? '').toLowerCase().includes(query),
          )
          .sort((a, b) => lastUsedAt(b) - lastUsedAt(a));
        const matchesPullRequest = (repo.openPullRequests ?? []).some(
          (pr) =>
            pr.branch.toLowerCase().includes(query) ||
            pr.title.toLowerCase().includes(query) ||
            `#${pr.number}`.includes(query.replace(/^#?/, '#')),
        );
        return { repo, worktrees, matchesRepo: matchesRepo || matchesPullRequest };
      })
      .filter(({ worktrees, matchesRepo }) => matchesRepo || worktrees.length > 0)
      .sort(
        (a, b) =>
          Math.max(0, ...b.repo.worktrees.map(lastUsedAt)) -
          Math.max(0, ...a.repo.worktrees.map(lastUsedAt)),
      );
  }, [snapshot, query]);

  // Pinned worktrees resolved against the snapshot, most recently used first; a pin whose
  // worktree no longer exists is simply not shown (and dropped for good on delete).
  const pinnedRows = useMemo(() => {
    if (!snapshot) return [];
    return pinned
      .flatMap((path) => {
        for (const repo of snapshot.repos) {
          const worktree = repo.worktrees.find((item) => item.path === path);
          if (worktree) return [{ repo, worktree }];
        }
        return [];
      })
      .sort((a, b) => lastUsedAt(b.worktree) - lastUsedAt(a.worktree));
  }, [snapshot, pinned]);

  const attention = snapshot
    ? Object.values(snapshot.chats).filter((chat) => chat.state === 'waiting' || chat.unread).length
    : 0;
  useEffect(() => {
    document.title = attention > 0 ? `(${attention}) difit hub` : 'difit hub';
  }, [attention]);

  useEffect(() => {
    if (selectRequest) select(selectRequest.path);
  }, [selectRequest, select]);

  return (
    <div className="flex h-screen bg-github-bg-primary text-github-text-primary">
      <aside className="flex w-80 shrink-0 flex-col border-r border-github-border bg-github-bg-secondary">
        <div className="flex items-center gap-2 border-b border-github-border px-3 py-2">
          <FolderGit2 size={16} className="text-github-text-secondary" />
          <span className="text-sm font-semibold whitespace-nowrap">difit hub</span>
          <span
            className={`h-2 w-2 rounded-full ${connected ? 'bg-github-accent' : 'bg-github-danger'}`}
            title={connected ? 'Connected' : 'Disconnected from the hub'}
          />
          <button
            type="button"
            onClick={() => void setColorVision(redTint ? 'normal' : 'redTint')}
            className={`ml-auto flex items-center gap-1 rounded px-1.5 whitespace-nowrap py-0.5 text-[11px] ${
              redTint
                ? 'bg-github-bg-tertiary text-github-text-primary'
                : 'text-github-text-secondary hover:bg-github-bg-tertiary'
            }`}
            title={
              redTint
                ? 'Red tint colors are on (for a red screen filter). Click for normal colors.'
                : 'Colors that stay readable under a red screen filter, for the hub and every worktree'
            }
            aria-pressed={redTint}
          >
            <Eye size={12} /> Red tint
          </button>
          <ThemeSwitch theme={theme} onChange={(next) => void setTheme(next)} />
          <button
            type="button"
            onClick={() => void refresh()}
            className="rounded p-1 text-github-text-secondary hover:bg-github-bg-tertiary"
            title="Rescan repos and worktrees"
          >
            <RefreshCw size={14} className={refreshing ? 'animate-spin' : ''} />
          </button>
          {snapshot && (
            <button
              type="button"
              onClick={() =>
                void hubRequest('POST', 'notifications', { enabled: !snapshot.notifications })
              }
              className={`rounded p-1 hover:bg-github-bg-tertiary ${
                snapshot.notifications ? 'text-github-text-secondary' : 'text-github-text-muted'
              }`}
              title={
                snapshot.notifications
                  ? 'macOS notifications when a chat waits for you or finishes. Click to turn off.'
                  : 'Turn on macOS notifications when a chat waits for you or finishes'
              }
              aria-pressed={snapshot.notifications}
            >
              {snapshot.notifications ? <Bell size={14} /> : <BellOff size={14} />}
            </button>
          )}
          <RestartHubButton />
        </div>

        <div className="space-y-2 border-b border-github-border p-2">
          <div className="flex items-stretch gap-2">
            <button
              type="button"
              onClick={() => setShowNewTask(true)}
              className="flex flex-1 items-center justify-center gap-1.5 rounded bg-github-accent px-3 py-1.5 text-sm font-medium text-white hover:opacity-90"
            >
              <Plus size={14} /> New task
            </button>
            {snapshot?.claudeConfigPath && (
              <button
                type="button"
                onClick={() => select(snapshot.claudeConfigPath ?? '')}
                className={`flex shrink-0 items-center justify-center rounded border border-github-border px-2.5 transition-colors ${
                  selected === snapshot.claudeConfigPath
                    ? 'bg-github-bg-tertiary'
                    : 'hover:bg-github-bg-tertiary'
                }`}
                title="Your Claude setup (~/.claude): read CLAUDE.md, skills, agents and memory, and chat to change them"
                aria-label="Open your Claude setup"
                aria-pressed={selected === snapshot.claudeConfigPath}
              >
                <ClaudeLogo size={16} />
              </button>
            )}
            <button
              type="button"
              // Okta refuses to be iframed (frame-ancestors 'self'), so the closest
              // thing to an embed is the reusable popup, straight from one click.
              onClick={(e) => {
                if (e.shiftKey || !openPopup(OKTA_URL)) setPanel('apps');
              }}
              className={`flex shrink-0 items-center justify-center rounded border border-github-border px-2.5 transition-colors ${
                panel === 'apps'
                  ? 'bg-github-bg-tertiary text-github-text-primary'
                  : 'text-github-text-secondary hover:bg-github-bg-tertiary'
              }`}
              title="Open id.iceye.com in the popup (Shift+click for the shortcuts panel)"
              aria-label="Open id.iceye.com"
              aria-pressed={panel === 'apps'}
            >
              <LayoutGrid size={16} />
            </button>
          </div>
          <PanelButton
            active={panel === 'reviews'}
            onClick={() => setPanel('reviews')}
            title="PRs waiting for your review, yours and your teams'"
          >
            <Eye size={13} /> Reviews
            {reviewCount > 0 && (
              <span className="ml-auto rounded-full bg-github-warning px-1.5 text-[10px] font-semibold text-black">
                {reviewCount}
              </span>
            )}
          </PanelButton>
          <PanelButton
            active={panel === 'notebooks'}
            onClick={() => setPanel('notebooks')}
            title="Notebooks for testing and knowledge (~/pynbs)"
          >
            <FlaskConical size={13} /> Notebooks
          </PanelButton>
          <PanelButton
            active={panel === 'postgres'}
            onClick={() => setPanel('postgres')}
            title="pgconsole: a Postgres editor, running on localhost"
          >
            <Database size={13} /> Postgres
          </PanelButton>
          <PanelButton
            active={panel === 'automation'}
            onClick={() => setPanel('automation')}
            title="Clean up worktrees, large files and Docker images"
          >
            <Timer size={13} /> Automation
          </PanelButton>
          <label className="flex items-center gap-1.5 rounded border border-github-border bg-github-bg-primary px-2 py-1">
            <Search size={12} className="text-github-text-muted" />
            <input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter repos, branches, tasks"
              className="w-full bg-transparent text-xs outline-none placeholder:text-github-text-muted"
            />
          </label>
        </div>

        <nav className="flex-1 overflow-y-auto py-1" aria-label="Repositories">
          {!snapshot && <div className="p-3 text-xs text-github-text-muted">Scanning repos…</div>}
          {snapshot && repos.length === 0 && (
            <div className="p-3 text-xs text-github-text-muted">No matching repos.</div>
          )}
          {!query && pinnedRows.length > 0 && (
            <section className="mb-1 border-b border-github-border pb-1">
              <div className="flex items-center gap-1 px-2 py-1 text-xs font-semibold text-github-text-secondary">
                <Pin size={12} />
                <span>Pinned</span>
              </div>
              <ul>
                {pinnedRows.map(({ repo, worktree }) => (
                  <WorktreeRow
                    key={worktree.path}
                    worktree={worktree}
                    chat={snapshot?.chats[worktree.path]}
                    selected={!showPanel && worktree.path === selected}
                    onSelect={() => select(worktree.path)}
                    repoName={repo.name}
                    pinned
                    onTogglePin={() => togglePin(worktree.path)}
                  />
                ))}
              </ul>
            </section>
          )}
          {repos.map(({ repo, worktrees }) => {
            const isCollapsed = collapsed[repo.path] && !query;
            const isExpanded = expanded[repo.path] || !!query;
            // The compact view shows at most RECENT_WORKTREES rows per repo; the rest
            // sit behind "Show N more". Slots go to active chats first, then scratch
            // checkouts (/tmp/hub), then recent attached worktrees - but the rows keep
            // the list's own (most recently used) order.
            const withChats = worktrees.filter((worktree) =>
              hasChat(snapshot?.chats[worktree.path]),
            );
            const scratch = worktrees.filter(
              (worktree) => !withChats.includes(worktree) && isScratchPath(worktree.path),
            );
            const rest = worktrees.filter(
              (worktree) =>
                !withChats.includes(worktree) && !scratch.includes(worktree) && !worktree.detached,
            );
            const allowed = new Set([...withChats, ...scratch, ...rest].slice(0, RECENT_WORKTREES));
            const visible = isExpanded
              ? worktrees
              : worktrees.filter((worktree) => allowed.has(worktree));
            const hidden = worktrees.length - visible.length;
            return (
              <section key={repo.path} className="mb-1">
                <button
                  type="button"
                  onClick={() =>
                    setCollapsed((current) => ({ ...current, [repo.path]: !current[repo.path] }))
                  }
                  className="sticky top-0 z-10 flex w-full items-center gap-1.5 border-t border-github-border bg-github-bg-secondary px-2 pb-1.5 pt-2.5 text-left text-github-text-primary hover:text-github-accent"
                  title={repo.path}
                >
                  {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                  <span className="truncate text-sm font-bold tracking-tight">{repo.name}</span>
                  {repo.scratch && (
                    <span
                      className="shrink-0 rounded border border-github-warning/50 px-1 font-normal text-[10px] text-github-warning"
                      title="Scratch checkout in /tmp/hub: throwaway, gone on reboot"
                    >
                      tmp
                    </span>
                  )}
                  {repo.owner && (
                    <span className="truncate text-[11px] font-normal text-github-text-muted">
                      {repo.owner}
                    </span>
                  )}
                  <RepoAttention repo={repo} chats={snapshot?.chats ?? {}} />
                </button>
                {!isCollapsed && (
                  <ul>
                    {visible.map((worktree) => (
                      <WorktreeRow
                        key={worktree.path}
                        worktree={worktree}
                        chat={snapshot?.chats[worktree.path]}
                        selected={!showPanel && worktree.path === selected}
                        onSelect={() => select(worktree.path)}
                        pinned={pinned.includes(worktree.path)}
                        onTogglePin={() => togglePin(worktree.path)}
                      />
                    ))}
                    {(repo.openPullRequests ?? [])
                      .filter(
                        (pr) =>
                          !query ||
                          pr.branch.toLowerCase().includes(query) ||
                          pr.title.toLowerCase().includes(query) ||
                          `#${pr.number}`.includes(query.replace(/^#?/, '#')),
                      )
                      .map((pr) => (
                        <PullRequestRow
                          key={pr.number}
                          pr={pr}
                          onOpen={async () => {
                            const { path } = await hubRequest<{ path: string }>(
                              'POST',
                              'checkout',
                              { repoPath: repo.path, branch: pr.branch },
                            );
                            select(path);
                          }}
                        />
                      ))}
                    {hidden > 0 && (
                      <li>
                        <button
                          type="button"
                          onClick={() =>
                            setExpanded((current) => ({ ...current, [repo.path]: true }))
                          }
                          className="w-full py-0.5 pl-7 text-left text-xs text-github-text-muted hover:text-github-text-secondary"
                        >
                          Show {hidden} more
                        </button>
                      </li>
                    )}
                    {isExpanded && !query && worktrees.length > RECENT_WORKTREES && (
                      <li>
                        <button
                          type="button"
                          onClick={() =>
                            setExpanded((current) => ({ ...current, [repo.path]: false }))
                          }
                          className="w-full py-0.5 pl-7 text-left text-xs text-github-text-muted hover:text-github-text-secondary"
                        >
                          Show less
                        </button>
                      </li>
                    )}
                  </ul>
                )}
              </section>
            );
          })}
        </nav>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col">
        <TodosBanner api={todos} anchorRef={todosWindow.anchorRef} onOpen={todosWindow.toggle} />
        {!showPanel && selected && selectedFound ? (
          <WorktreeHeader
            key={selectedFound.worktree.path}
            repo={selectedFound.repo}
            worktree={selectedFound.worktree}
            chat={selectedChat}
            onDeleted={onDeleted}
            notebookView={notebookViews[selectedFound.worktree.path]}
            onShowNotebook={(notebookPath) =>
              showNotebook(selectedFound.worktree.path, notebookPath)
            }
            onShowDiff={() => showDiff(selectedFound.worktree.path)}
            prShowing={prShowing[selectedFound.worktree.path] === true}
            onShowPr={() => showPr(selectedFound.worktree.path)}
          />
        ) : null}
        <div className="relative flex-1">
          {mounted.map((path) => {
            const chat = snapshot?.chats[path];
            const visible = !showPanel && path === selected;
            if (!chat?.url) return null;
            return (
              <WorktreeFrame
                key={`${path}:${chat.url}:${colorVision}:${theme}`}
                url={chat.url}
                title={`difit ${path}`}
                visible={visible}
                chatOnly={!!notebookViews[path]?.showing}
              />
            );
          })}
          {mounted.map((path) => {
            const view = notebookViews[path];
            if (!view) return null;
            const visible = !showPanel && path === selected && view.showing;
            return (
              <iframe
                key={`notebook:${path}:${view.url}`}
                src={view.url}
                title={`notebook ${view.path}`}
                className={`absolute inset-y-0 left-0 h-full border-0 bg-github-bg-primary ${visible ? '' : 'invisible'}`}
                // An iframe does not stretch between left and right like a div; it needs a width.
                style={{ width: `calc(100% - ${NOTEBOOK_CHAT_WIDTH}px)` }}
              />
            );
          })}
          {mounted.map((path) => {
            if (!(path in prShowing)) return null;
            const visible = !showPanel && path === selected && prShowing[path];
            return (
              <div
                key={`pr:${path}`}
                className={`absolute inset-0 bg-github-bg-primary ${visible ? '' : 'invisible'}`}
              >
                <PrPanel path={path} />
              </div>
            );
          })}
          {panel === 'automation' && (
            <div className="absolute inset-0 bg-github-bg-primary">
              <AutomationPanel />
            </div>
          )}
          {panel === 'apps' && (
            <div className="absolute inset-0 bg-github-bg-primary">
              <AppsPanel />
            </div>
          )}
          {panel === 'notebooks' && (
            <div className="absolute inset-0 bg-github-bg-primary">
              <NotebooksPanel />
            </div>
          )}
          {panel === 'postgres' && (
            <div className="absolute inset-0 bg-github-bg-primary">
              <PostgresPanel />
            </div>
          )}
          {panel === 'reviews' && (
            <div className="absolute inset-0 bg-github-bg-primary">
              <ReviewsPanel onOpenWorktree={select} />
            </div>
          )}
          {!showPanel && selected && selectedFound && !selectedChat?.url && (
            <div className="flex h-full items-center justify-center text-sm text-github-text-secondary">
              {openError || selectedChat?.state === 'error' ? (
                <pre className="max-w-2xl whitespace-pre-wrap text-xs text-github-danger">
                  {openError ?? selectedChat?.error}
                </pre>
              ) : (
                <span className="flex items-center gap-2">
                  <Loader2 size={14} className="animate-spin" /> Starting diff and chat…
                </span>
              )}
            </div>
          )}
          {!showPanel && (!selected || (snapshot && !selectedFound)) && (
            <div className="flex h-full flex-col items-center justify-center gap-3 text-sm text-github-text-secondary">
              {deletedNote && (
                <p className="max-w-2xl break-all text-xs text-github-text-muted">{deletedNote}</p>
              )}
              <p>Pick a worktree on the left, or start something new.</p>
              <button
                type="button"
                onClick={() => setShowNewTask(true)}
                className="flex items-center gap-1.5 rounded bg-github-accent px-3 py-1.5 text-white"
              >
                <Plus size={14} /> New task
              </button>
            </div>
          )}
        </div>
      </main>

      {showNewTask && snapshot && (
        <NewTaskDialog
          repos={snapshot.repos}
          defaultRepoPath={selectedFound?.repo.path}
          onClose={() => setShowNewTask(false)}
          onCreated={(path) => {
            setShowNewTask(false);
            select(path);
          }}
        />
      )}
      {todosWindow.open && (
        <TodosPopover
          api={todos}
          anchorRef={todosWindow.anchorRef}
          onClose={() => todosWindow.setOpen(false)}
          context={
            selected && selectedFound
              ? {
                  path: selected,
                  label: `${selectedFound.repo.name} · ${selectedFound.worktree.branch ?? 'detached'}`,
                }
              : undefined
          }
          onOpenWorktree={select}
        />
      )}
    </div>
  );
}

function PanelButton({
  active,
  onClick,
  title,
  children,
}: {
  active: boolean;
  onClick: () => void;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex w-full items-center gap-1.5 rounded px-2 py-1 text-xs ${
        active
          ? 'bg-github-bg-tertiary font-semibold text-github-text-primary'
          : 'text-github-text-secondary hover:bg-github-bg-tertiary/60'
      }`}
      title={title}
    >
      {children}
    </button>
  );
}

// A sliding Dark / Light switch for the hub and every worktree view.
function ThemeSwitch({
  theme,
  onChange,
}: {
  theme: 'light' | 'dark';
  onChange: (theme: 'light' | 'dark') => void;
}) {
  const light = theme === 'light';
  return (
    <button
      type="button"
      role="switch"
      aria-checked={light}
      aria-label="Light theme"
      onClick={() => onChange(light ? 'dark' : 'light')}
      className="relative flex h-5 w-10 shrink-0 items-center rounded-full border border-github-border bg-github-bg-tertiary"
      title={light ? 'Light theme. Click for dark.' : 'Dark theme. Click for light.'}
    >
      <Moon size={10} className="absolute left-1 text-github-text-muted" />
      <Sun size={10} className="absolute right-1 text-github-text-muted" />
      <span
        className={`absolute top-0.5 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-github-text-secondary transition-transform ${
          light ? 'translate-x-[22px]' : 'translate-x-0.5'
        }`}
      />
    </button>
  );
}

// Width of the chat column kept beside a notebook.
const NOTEBOOK_CHAT_WIDTH = 440;

// A worktree's difit page. With a notebook showing it shrinks to a column on the right and is told
// to show just its chat (same page and session, so the conversation carries on).
function WorktreeFrame({
  url,
  title,
  visible,
  chatOnly,
}: {
  url: string;
  title: string;
  visible: boolean;
  chatOnly: boolean;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const tell = useCallback(() => {
    frame.current?.contentWindow?.postMessage(
      { type: 'difit-hub:chat-only', chatOnly },
      new URL(url).origin,
    );
  }, [chatOnly, url]);
  useEffect(tell, [tell]);
  return (
    <iframe
      ref={frame}
      src={url}
      title={title}
      onLoad={tell}
      className={`absolute inset-y-0 right-0 h-full border-0 ${visible ? '' : 'invisible'} ${
        chatOnly ? 'border-l border-github-border' : 'left-0 w-full'
      }`}
      style={chatOnly ? { width: NOTEBOOK_CHAT_WIDTH } : undefined}
    />
  );
}

// The Claude spark, in Claude's orange.
function ClaudeLogo({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <g stroke="#D97757" strokeWidth="2.4" strokeLinecap="round">
        {[0, 30, 60, 90, 120, 150].map((angle) => (
          <line key={angle} x1="12" y1="3" x2="12" y2="21" transform={`rotate(${angle} 12 12)`} />
        ))}
      </g>
    </svg>
  );
}

const PR_STYLES: Record<string, { className: string; label: string }> = {
  OPEN: { className: 'text-github-accent border-github-accent/60', label: 'Open' },
  DRAFT: { className: 'text-github-text-secondary border-github-border', label: 'Draft' },
  MERGED: { className: 'text-github-merged border-github-merged/60', label: 'Merged' },
  CLOSED: { className: 'text-github-danger border-github-danger/60', label: 'Closed' },
};

const CHECKS_STYLES = {
  pass: { icon: Check, className: 'text-github-accent', label: 'Checks passed' },
  fail: { icon: X, className: 'text-github-danger', label: 'Checks failing' },
  pending: { icon: Dot, className: 'text-github-warning', label: 'Checks running' },
} as const;

const REVIEW_STYLES = {
  approved: { className: 'text-github-accent', short: 'approved', label: 'Approved' },
  changes: { className: 'text-github-danger', short: 'changes', label: 'Changes requested' },
  required: { className: 'text-github-text-muted', short: 'in review', label: 'Review required' },
} as const;

// CI and review state of an open PR, shown under its number: "✓ approved".
function PrStatus({ pr }: { pr: HubPullRequest }) {
  if (pr.state !== 'OPEN' || (!pr.checks && !pr.review)) return null;
  const checks = pr.checks && CHECKS_STYLES[pr.checks];
  const review = pr.review && REVIEW_STYLES[pr.review];
  const title = [checks?.label, review?.label].filter(Boolean).join(', ');
  return (
    <span className="flex items-center gap-0.5 text-[10px] leading-none" title={title}>
      {checks && <checks.icon size={12} strokeWidth={3} className={checks.className} />}
      {review && <span className={review.className}>{review.short}</span>}
    </span>
  );
}

// "#82" linking to the PR, colored by its state. A span, since it sits inside the row button.
function PrBadge({ pr, large = false }: { pr: HubPullRequest; large?: boolean }) {
  const style = PR_STYLES[pr.state === 'OPEN' && pr.isDraft ? 'DRAFT' : pr.state] ?? PR_STYLES.OPEN;
  const openPr = (event: React.SyntheticEvent) => {
    event.stopPropagation();
    event.preventDefault();
    if (!openPopup(pr.url)) window.open(pr.url, '_blank', 'noopener');
  };
  // "owner/repo" from https://github.com/owner/repo/pull/82.
  const repo = /github\.com\/([^/]+\/[^/]+)\/pull\//.exec(pr.url)?.[1];
  const details = (
    <span className="flex flex-col gap-1 text-sm leading-snug">
      {repo && (
        <span>
          <span className="text-github-text-muted">Repo: </span>
          <span className="font-semibold">{repo}</span>
        </span>
      )}
      <span className={`font-semibold ${style?.className ?? ''}`}>
        {style?.label ?? ''} PR #{pr.number}
      </span>
      <span>{pr.title}</span>
      {pr.state === 'OPEN' && (pr.checks || pr.review) && (
        <span className="text-github-text-muted">
          {[
            pr.checks && CHECKS_STYLES[pr.checks].label,
            pr.review && REVIEW_STYLES[pr.review].label,
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
      )}
    </span>
  );
  return (
    <Tooltip content={details} placement="left" className="w-72">
      <span
        role="link"
        tabIndex={0}
        onClick={openPr}
        onKeyDown={(event) => event.key === 'Enter' && openPr(event)}
        className={`shrink-0 cursor-pointer rounded border font-bold tracking-wide hover:underline ${
          large ? 'px-1.5 py-px text-sm leading-tight' : 'px-1.5 text-xs'
        } ${style?.className ?? ''}`}
        // Empty title keeps the row's own browser tooltip from showing over this one.
        title=""
      >
        #{pr.number}
      </span>
    </Tooltip>
  );
}

// One of your open PRs with no worktree yet: shown dimmed, clicking checks it out.
function PullRequestRow({ pr, onOpen }: { pr: HubBranchPullRequest; onOpen: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const heading = worktreeHeading({
    path: '',
    branch: pr.branch,
    pr,
    detached: false,
    isMain: false,
    prunable: false,
    lastActivity: 0,
  });
  return (
    <li>
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setError(null);
          onOpen()
            .catch((cause: unknown) =>
              setError(cause instanceof Error ? cause.message : String(cause)),
            )
            .finally(() => setBusy(false));
        }}
        className="flex w-full items-start gap-2 py-1 pl-4 pr-2 text-left opacity-70 hover:bg-github-bg-tertiary/60 hover:opacity-100"
        title={`${pr.title}\nNo worktree yet. Click to check out ${pr.branch} in a new worktree.`}
      >
        <span className="mt-1.5 flex h-2 w-2 shrink-0 items-center justify-center">
          {busy && <Loader2 size={10} className="animate-spin text-github-text-muted" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="line-clamp-2 text-xs italic leading-snug text-github-text-secondary">
            <KindTag kind={heading.kind} />
            {heading.title}
          </span>
          <span className="mt-0.5 flex items-center gap-1.5 text-[11px] text-github-text-muted">
            <span className="truncate">
              {error ?? (busy ? 'Creating worktree…' : 'No worktree yet, click to open')}
            </span>
          </span>
        </span>
        <span className="flex shrink-0 flex-col items-end gap-1">
          <PrBadge pr={pr} large />
          <PrStatus pr={pr} />
        </span>
      </button>
    </li>
  );
}

function RepoAttention({ repo, chats }: { repo: HubRepo; chats: Record<string, HubChat> }) {
  const waiting = repo.worktrees.filter((worktree) => {
    const chat = chats[worktree.path];
    return chat?.state === 'waiting' || chat?.unread;
  }).length;
  if (waiting === 0) return null;
  return (
    <span className="ml-auto rounded-full bg-github-warning px-1.5 text-[10px] font-semibold text-black">
      {waiting}
    </span>
  );
}

function WorktreeRow({
  worktree,
  chat,
  selected,
  onSelect,
  repoName,
  pinned = false,
  onTogglePin,
}: {
  worktree: HubWorktree;
  chat: HubChat | undefined;
  selected: boolean;
  onSelect: () => void;
  repoName?: string;
  pinned?: boolean;
  onTogglePin?: () => void;
}) {
  const dot = chatDot(chat);
  const heading = worktreeHeading(worktree, chat?.task);
  const togglePin = (event: React.SyntheticEvent) => {
    event.stopPropagation();
    event.preventDefault();
    onTogglePin?.();
  };
  const tooltip = [
    heading.title,
    worktreeLabel(worktree),
    chat?.task && chat.task !== heading.title ? `Chat: ${chat.task}` : undefined,
    worktree.path,
  ]
    .filter(Boolean)
    .join('\n');
  return (
    <li>
      <button
        type="button"
        onClick={onSelect}
        className={`group flex w-full items-start gap-2 py-1.5 pl-4 pr-2 text-left ${
          selected ? 'bg-github-bg-tertiary' : 'hover:bg-github-bg-tertiary/60'
        }`}
        title={tooltip}
      >
        <span className="mt-1.5 flex h-2 w-2 shrink-0 items-center justify-center">
          {dot && <span className={`h-2 w-2 rounded-full ${dot.className}`} title={dot.label} />}
        </span>
        <span className="min-w-0 flex-1">
          {/* What the work is, in words, on up to two lines. */}
          <span
            className={`line-clamp-2 text-xs leading-snug ${selected ? 'font-semibold text-github-text-primary' : 'text-github-text-primary'}`}
          >
            <KindTag kind={heading.kind} />
            {heading.title}
          </span>
          {/* Where it lives: repo (in the pinned list), PR, branch. */}
          <span className="mt-0.5 flex items-center gap-1.5 text-[11px] text-github-text-muted">
            {repoName && (
              <span className="shrink-0 font-semibold text-github-text-secondary">{repoName}</span>
            )}
            <span className="truncate font-mono text-[10px]">{worktreeLabel(worktree)}</span>
            {isScratchPath(worktree.path) && (
              <span
                className="shrink-0 rounded border border-github-warning/50 px-1 text-[10px] text-github-warning"
                title="Scratch checkout in /tmp/hub: throwaway, gone on reboot"
              >
                tmp
              </span>
            )}
            {worktree.isMain && (
              <span className="shrink-0 rounded border border-github-border px-1 text-[10px] text-github-text-muted">
                main checkout
              </span>
            )}
          </span>
        </span>
        {/* Right column: pin and last used, with the PR number under them. */}
        <span className="flex shrink-0 flex-col items-end gap-1">
          <span className="flex items-center gap-2">
            {onTogglePin && (
              <span
                role="button"
                tabIndex={0}
                onClick={togglePin}
                onKeyDown={(event) => event.key === 'Enter' && togglePin(event)}
                className={`mt-0.5 shrink-0 ${
                  pinned
                    ? 'text-github-warning hover:text-github-text-primary'
                    : 'text-github-text-muted opacity-0 hover:text-github-text-primary focus-visible:opacity-100 group-hover:opacity-100'
                }`}
                title={
                  pinned ? 'Unpin from the top of the sidebar' : 'Pin to the top of the sidebar'
                }
              >
                <Pin size={12} className={pinned ? 'fill-current' : ''} />
              </span>
            )}
            <span className="mt-0.5 shrink-0 text-[10px] text-github-text-muted">
              {timeAgo(lastUsedAt(worktree))}
            </span>
          </span>
          {worktree.pr && <PrBadge pr={worktree.pr} large />}
          {worktree.pr && <PrStatus pr={worktree.pr} />}
        </span>
      </button>
    </li>
  );
}

// Opens this worktree's test notebook, or asks its chat to build one with the
// review-pr-notebook skill.
function NotebookButton({
  repo,
  worktree,
  chat,
  view,
  prShowing,
  onShowNotebook,
  onShowDiff,
}: {
  repo: HubRepo;
  worktree: HubWorktree;
  chat: HubChat | undefined;
  view: NotebookView | undefined;
  prShowing: boolean;
  onShowNotebook: (notebookPath: string) => Promise<void>;
  onShowDiff: () => void;
}) {
  const { list, reload } = useNotebooks();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [asked, setAsked] = useState(false);
  const [makeForm, setMakeForm] = useState(false);
  const [focusNotes, setFocusNotes] = useState('');
  const mine = notebooksFor(list?.notebooks ?? [], repo.name, worktree.pr?.number, worktree.branch);
  const [latest] = mine;

  // While the chat builds the notebook, look for it now and then.
  useEffect(() => {
    if (!asked || latest) return;
    const timer = setInterval(() => void reload(), 15_000);
    return () => clearInterval(timer);
  }, [asked, latest, reload]);

  const run = (action: () => Promise<unknown>) => {
    setBusy(true);
    setNote(null);
    action()
      .catch((cause: unknown) => setNote(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false));
  };
  const className =
    'flex items-center gap-1 rounded border border-github-border px-2 py-0.5 text-github-text-secondary hover:bg-github-bg-tertiary disabled:opacity-50';

  return (
    <>
      {note && (
        <span className="max-w-64 truncate text-github-danger" title={note}>
          {note}
        </span>
      )}
      {latest ? (
        <>
          <span className="flex overflow-hidden rounded border border-github-border">
            <button
              type="button"
              onClick={onShowDiff}
              className={`px-2 py-0.5 ${
                view?.showing || prShowing
                  ? 'text-github-text-secondary hover:bg-github-bg-tertiary'
                  : 'bg-github-bg-tertiary font-semibold text-github-text-primary'
              }`}
              title="Show the diff and chat"
            >
              Diff
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => run(() => onShowNotebook(view?.path ?? latest.path))}
              className={`flex items-center gap-1 border-l border-github-border px-2 py-0.5 ${
                view?.showing
                  ? 'bg-github-bg-tertiary font-semibold text-github-text-primary'
                  : 'text-github-text-secondary hover:bg-github-bg-tertiary'
              }`}
              title={`Show ${latest.relativePath} here instead of the diff${mine.length > 1 ? ` (newest of ${mine.length}; all are in the Notebooks tab)` : ''}`}
            >
              {busy ? <Loader2 size={12} className="animate-spin" /> : <FlaskConical size={12} />}
              Notebook{mine.length > 1 ? ` (${mine.length})` : ''}
            </button>
          </span>
          <button
            type="button"
            onClick={() => run(() => openNotebook(view?.path ?? latest.path))}
            className="rounded p-1 text-github-text-muted hover:text-github-text-secondary"
            title="Open the notebook in its own window"
          >
            <ExternalLink size={12} />
          </button>
        </>
      ) : makeForm ? (
        <form
          className="flex items-center gap-1"
          onSubmit={(e) => {
            e.preventDefault();
            setMakeForm(false);
            run(async () => {
              await hubRequest('POST', 'notebooks/make', {
                path: worktree.path,
                ...(focusNotes.trim() ? { notes: focusNotes.trim() } : {}),
              });
              setAsked(true);
            });
          }}
        >
          <input
            autoFocus
            value={focusNotes}
            onChange={(e) => setFocusNotes(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && setMakeForm(false)}
            placeholder="Anything to focus on? (optional)"
            className="w-64 rounded border border-github-border bg-github-bg-primary px-2 py-0.5"
          />
          <button type="submit" className={className}>
            <FlaskConical size={12} /> Build
          </button>
          <button
            type="button"
            onClick={() => setMakeForm(false)}
            className="rounded p-1 text-github-text-muted hover:text-github-text-secondary"
            aria-label="Cancel"
          >
            <X size={12} />
          </button>
        </form>
      ) : (
        <button
          type="button"
          disabled={busy || asked || chat?.state === 'running' || chat?.state === 'waiting'}
          onClick={() => setMakeForm(true)}
          className={className}
          title="Ask this worktree's Claude chat to build a notebook for testing it by hand (review-pr-notebook skill)"
        >
          {busy ? <Loader2 size={12} className="animate-spin" /> : <FlaskConical size={12} />}
          {asked ? 'Building notebook…' : 'Make test notebook'}
        </button>
      )}
    </>
  );
}

// Rebuilds difit and restarts the hub, then reloads the page once the new hub answers.
function RestartHubButton() {
  const [phase, setPhase] = useState<'idle' | 'building' | 'restarting'>('idle');
  const restart = async () => {
    if (
      !window.confirm(
        'Rebuild difit and restart the hub?\n\nWorktree chats stop and start again when you open them.',
      )
    ) {
      return;
    }
    setPhase('building');
    try {
      await hubRequest('POST', 'restart');
    } catch (cause) {
      setPhase('idle');
      window.alert(cause instanceof Error ? cause.message : String(cause));
      return;
    }
    setPhase('restarting');
    // The old hub exits right after answering; wait for the new one.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    for (let attempt = 0; attempt < 60; attempt++) {
      const up = await fetch('/api/hub/state')
        .then((response) => response.ok)
        .catch(() => false);
      if (up) {
        window.location.reload();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    setPhase('idle');
    window.alert(
      'The hub did not come back within a minute; see /tmp/difit-hub.log or restart it by hand.',
    );
  };
  return (
    <button
      type="button"
      onClick={() => void restart()}
      disabled={phase !== 'idle'}
      className="flex items-center gap-1 rounded p-1 text-[11px] text-github-text-secondary hover:bg-github-bg-tertiary disabled:opacity-60"
      title="Rebuild difit and restart the hub"
    >
      <RotateCcw size={14} className={phase === 'idle' ? '' : 'animate-spin'} />
      {phase === 'building' ? 'Building…' : phase === 'restarting' ? 'Restarting…' : null}
    </button>
  );
}

// Grok (through Cursor) reviews the diff against the lean ladder plus security; findings land as diff comments.
function LeanReviewButton({ worktree }: { worktree: HubWorktree }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; error: boolean; detail?: string } | null>(null);
  const review = async () => {
    setBusy(true);
    setNote(null);
    try {
      const result = await hubRequest<{ added: number; text: string }>('POST', 'lean/review', {
        path: worktree.path,
      });
      setNote({
        text:
          result.added > 0
            ? `Grok: ${result.added} comment(s) on the diff`
            : 'Grok: nothing to delete, no security issues',
        error: false,
        detail: result.text,
      });
    } catch (cause) {
      setNote({ text: cause instanceof Error ? cause.message : String(cause), error: true });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {note && (
        <span
          className={`max-w-64 truncate ${note.error ? 'text-github-danger' : 'text-github-text-secondary'}`}
          title={note.detail ?? note.text}
        >
          {note.text}
        </span>
      )}
      <button
        type="button"
        disabled={busy}
        onClick={() => void review()}
        className="flex items-center gap-1 rounded border border-github-border px-2 py-0.5 text-github-text-secondary hover:bg-github-bg-tertiary disabled:opacity-50"
        title="Grok (through Cursor) reviews the diff in a throwaway copy: what can be deleted or replaced, and security issues, as comments on the diff"
      >
        {busy ? <Loader2 size={12} className="animate-spin" /> : <Leaf size={12} />}
        {busy ? 'Grok reviewing…' : 'Lean review'}
      </button>
    </>
  );
}

function WorktreeHeader({
  repo,
  worktree,
  chat,
  onDeleted,
  notebookView,
  onShowNotebook,
  onShowDiff,
  prShowing,
  onShowPr,
}: {
  repo: HubRepo;
  worktree: HubWorktree;
  chat: HubChat | undefined;
  onDeleted: (result: HubWorktreeDeleteResult) => void;
  notebookView: NotebookView | undefined;
  onShowNotebook: (notebookPath: string) => Promise<void>;
  onShowDiff: () => void;
  prShowing: boolean;
  onShowPr: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [showSessions, setShowSessions] = useState(false);
  const [showDelete, setShowDelete] = useState(false);
  const dot = chatDot(chat);

  return (
    <div className="relative flex items-center gap-2 border-b border-github-border bg-github-bg-secondary px-3 py-1.5 text-xs">
      <span className="shrink-0 whitespace-nowrap font-semibold text-github-text-secondary">
        {repo.name}
      </span>
      <span className="text-github-text-muted">/</span>
      <span className="truncate font-semibold">{worktreeLabel(worktree)}</span>
      {worktree.pr && <PrBadge pr={worktree.pr} />}
      {worktree.pr && (
        <span className="hidden min-w-0 truncate text-github-text-muted xl:inline">
          {worktree.pr.title}
        </span>
      )}
      {dot && (
        <span className="flex shrink-0 items-center gap-1 whitespace-nowrap text-github-text-muted">
          <span className={`h-2 w-2 rounded-full ${dot.className}`} />
          {dot.label}
        </span>
      )}
      <button
        type="button"
        onClick={() => {
          void navigator.clipboard.writeText(worktree.path).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          });
        }}
        className="flex min-w-0 items-center gap-1 truncate rounded px-1 text-github-text-muted hover:text-github-text-secondary"
        title="Copy path"
      >
        <Copy size={11} />
        <span className="truncate">{copied ? 'Copied' : worktree.path}</span>
      </button>
      <button
        type="button"
        onClick={() =>
          void hubRequest('POST', 'open-editor', { path: worktree.path }).catch((cause: unknown) =>
            window.alert(cause instanceof Error ? cause.message : String(cause)),
          )
        }
        className="shrink-0 rounded p-1 text-github-text-muted hover:text-github-text-secondary"
        title="Open this worktree in your editor (VS Code by default; set DIFIT_EDITOR to change)"
        aria-label="Open worktree in editor"
      >
        <SquarePen size={11} />
      </button>
      <div className="ml-auto flex shrink-0 items-center gap-1">
        {worktree.pr && (
          <button
            type="button"
            onClick={() => (prShowing ? onShowDiff() : onShowPr())}
            aria-pressed={prShowing}
            className={`flex items-center gap-1 rounded border border-github-border px-2 py-0.5 ${
              prShowing
                ? 'bg-github-bg-tertiary font-semibold text-github-text-primary'
                : 'text-github-text-secondary hover:bg-github-bg-tertiary'
            }`}
            title={
              prShowing
                ? 'Back to the diff'
                : `Show PR #${worktree.pr.number} here: description, reviews, comments, checks`
            }
          >
            <GitPullRequest size={12} /> PR
          </button>
        )}
        {!worktree.isMain && (
          <NotebookButton
            repo={repo}
            worktree={worktree}
            chat={chat}
            view={notebookView}
            prShowing={prShowing}
            onShowNotebook={onShowNotebook}
            onShowDiff={onShowDiff}
          />
        )}
        {!worktree.isMain && <LeanReviewButton worktree={worktree} />}
        <button
          type="button"
          onClick={() => {
            setShowDelete(false);
            setShowSessions((value) => !value);
          }}
          className="flex items-center gap-1 rounded border border-github-border px-2 py-0.5 text-github-text-secondary hover:bg-github-bg-tertiary"
          title="Continue a Claude Code session that ran in this worktree"
        >
          <History size={12} /> Attach session
        </button>
        {chat && chat.state !== 'stopped' && (
          <button
            type="button"
            onClick={() => void hubRequest('POST', 'stop', { path: worktree.path })}
            className="flex items-center gap-1 rounded border border-github-border px-2 py-0.5 text-github-text-secondary hover:bg-github-bg-tertiary"
            title="Stop this worktree's diff and chat (the chat is saved and resumes next time)"
          >
            <Square size={11} /> Stop
          </button>
        )}
        {!worktree.isMain && (
          <button
            type="button"
            onClick={() => {
              setShowSessions(false);
              setShowDelete((value) => !value);
            }}
            className="flex items-center gap-1 rounded border border-github-danger/60 px-2 py-0.5 text-github-danger hover:bg-github-danger/10"
            title="Remove this worktree's folder (refused if anything would be lost)"
          >
            <Trash2 size={12} /> Delete worktree
          </button>
        )}
      </div>
      {showSessions && (
        <AttachSessionMenu
          path={worktree.path}
          currentSessionId={chat?.sessionId}
          onClose={() => setShowSessions(false)}
        />
      )}
      {showDelete && (
        <DeleteWorktreeMenu
          path={worktree.path}
          onClose={() => setShowDelete(false)}
          onDeleted={(result) => {
            setShowDelete(false);
            onDeleted(result);
          }}
        />
      )}
    </div>
  );
}
