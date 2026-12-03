import {
  Check,
  ChevronRight,
  Flame,
  ListTodo,
  Loader2,
  Pencil,
  Plus,
  Repeat,
  Send,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
  type RefObject,
} from 'react';

import type { HubTodo } from '../../types/hub';

import { hubRequest, timeAgo } from './hubApi';

const OPEN_KEY = 'difit.hub.todos.open';
const TAB_KEY = 'difit.hub.todos.tab';
const WIDTH = 320;
const MARGIN = 12;
const GAP = 8;
const TODOS_SHORTCUT = 'Alt+T';

interface Position {
  x: number;
  y: number;
}

export interface TodosApi {
  todos: HubTodo[] | null;
  error: string | null;
  add: (
    text: string,
    worktree?: { path: string; label: string },
    repeat?: 'daily',
  ) => Promise<void>;
  update: (
    id: string,
    patch: { text?: string; done?: boolean; repeat?: 'daily' | null },
  ) => Promise<void>;
  remove: (ids: string[]) => Promise<void>;
  // Sends the todo to a worktree's Claude chat; resolves with the worktree path, or null on error.
  send: (id: string, path?: string) => Promise<string | null>;
}

function isTodo(value: unknown): value is HubTodo {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as HubTodo).id === 'string' &&
    typeof (value as HubTodo).text === 'string'
  );
}

// An older hub without the todos endpoints answers with HTML or an error object.
function todoList(value: unknown): HubTodo[] {
  return Array.isArray(value) ? value.filter(isTodo) : [];
}

export function useTodos(live?: HubTodo[] | null): TodosApi {
  const [todos, setTodos] = useState<HubTodo[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const guard = useCallback(async (action: () => Promise<void>) => {
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);

  // The hub stream resends the whole list on every change (chats add todos too); it wins
  // over anything fetched or edited locally, so stale rows never linger on screen.
  useEffect(() => {
    if (live) setTodos(live);
  }, [live]);

  useEffect(() => {
    void guard(async () => {
      try {
        const fetched = todoList(await hubRequest<unknown>('GET', 'todos'));
        setTodos((current) => current ?? fetched);
      } catch (cause) {
        setTodos((current) => current ?? []);
        throw cause;
      }
    });
  }, [guard]);

  return {
    todos,
    error,
    add: (text, worktree, repeat) =>
      guard(async () => {
        const todo = await hubRequest<unknown>('POST', 'todos', { text, worktree, repeat });
        if (!isTodo(todo)) throw new Error('The hub did not save the todo; restart it');
        // The live stream may have already delivered this todo (its broadcast can beat
        // the POST response), so drop any copy of it before prepending.
        setTodos((current) => [todo, ...(current ?? []).filter((t) => t.id !== todo.id)]);
      }),
    update: (id, patch) =>
      guard(async () => {
        const next = await hubRequest<unknown>('POST', 'todos/update', { id, ...patch });
        if (!isTodo(next)) throw new Error('The hub did not save the todo; restart it');
        setTodos((current) => (current ?? []).map((todo) => (todo.id === id ? next : todo)));
      }),
    remove: (ids) =>
      guard(async () =>
        setTodos(todoList(await hubRequest<unknown>('POST', 'todos/delete', { ids }))),
      ),
    send: async (id, path) => {
      setError(null);
      try {
        const result = await hubRequest<{ path: string }>('POST', 'todos/send', { id, path });
        return result.path;
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
        return null;
      }
    },
  };
}

function readOpen(): boolean {
  try {
    return window.localStorage.getItem(OPEN_KEY) === 'true';
  } catch {
    return false;
  }
}

type TodosTab = 'todos' | 'routines';

function readTab(): TodosTab {
  try {
    return window.localStorage.getItem(TAB_KEY) === 'routines' ? 'routines' : 'todos';
  } catch {
    return 'todos';
  }
}

function clamp(position: Position, height: number): Position {
  return {
    x: Math.min(Math.max(MARGIN, position.x), window.innerWidth - WIDTH - MARGIN),
    y: Math.min(Math.max(MARGIN, position.y), window.innerHeight - Math.min(height, 120) - MARGIN),
  };
}

// The open state and the toggle, for the sidebar button and the floating window.
function anchoredPosition(anchor: HTMLElement | null, height: number): Position {
  const rect = anchor?.getBoundingClientRect();
  if (!rect) return clamp({ x: window.innerWidth, y: window.innerHeight }, height);
  const fitsRight = rect.right + GAP + WIDTH + MARGIN <= window.innerWidth;
  return clamp(
    fitsRight ? { x: rect.right + GAP, y: rect.top } : { x: rect.left, y: rect.bottom + GAP },
    height,
  );
}

export function useTodosWindow() {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(readOpen);
  useEffect(() => {
    try {
      window.localStorage.setItem(OPEN_KEY, String(open));
    } catch {
      // Ignore storage errors (private mode etc.).
    }
  }, [open]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey && !e.metaKey && !e.ctrlKey && e.code === 'KeyT') {
        e.preventDefault();
        setOpen((value) => !value);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return { open, setOpen, anchorRef, toggle: () => setOpen((value) => !value) };
}

const ANIMATION_CSS = `
@keyframes todos-pop { from { opacity: 0; transform: scale(0.96) translateY(4px); } to { opacity: 1; transform: none; } }
@keyframes todos-item-in { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: none; } }
.todos-pop { animation: todos-pop 140ms cubic-bezier(0.2, 0.8, 0.2, 1); transform-origin: top left; }
.todos-item-in { animation: todos-item-in 180ms ease-out; }
@media (prefers-reduced-motion: reduce) { .todos-pop, .todos-item-in { animation: none; } }
`;

// Rendered by the button itself: the popover's own <style> is only mounted while it is open.
const BADGE_CSS = `
@keyframes todos-badge-pop { 0% { transform: scale(0.3); } 55% { transform: scale(1.25); } 100% { transform: scale(1); } }
/* A hard bounce every few seconds: motion is what the corner of the eye actually notices. */
@keyframes todos-badge-nudge {
  0%, 16%, 100% { transform: none; }
  4% { transform: translateY(-4px) scale(1.25); }
  8% { transform: translateY(1px) scale(0.9); }
  12% { transform: translateY(-2px) scale(1.1); }
}
@keyframes todos-badge-ping { 0% { transform: scale(1); opacity: 0.75; } 70%, 100% { transform: scale(2.4); opacity: 0; } }
@keyframes todos-btn-glow {
  0%, 100% {
    border-color: color-mix(in srgb, var(--color-github-warning) 45%, var(--color-github-border));
    box-shadow: 0 0 0 0 transparent;
  }
  50% {
    border-color: var(--color-github-warning);
    box-shadow: 0 0 12px 1px color-mix(in srgb, var(--color-github-warning) 50%, transparent);
  }
}
.todos-badge {
  animation:
    todos-badge-pop 320ms cubic-bezier(0.34, 1.56, 0.64, 1),
    todos-badge-nudge 3.2s ease-in-out 1.4s infinite;
  background: linear-gradient(
    to bottom,
    color-mix(in srgb, var(--color-github-warning) 60%, #ffe08a),
    color-mix(in srgb, var(--color-github-warning) 88%, #5c3d00)
  );
  box-shadow:
    0 1px 2px rgb(0 0 0 / 0.35),
    0 0 12px color-mix(in srgb, var(--color-github-warning) 65%, transparent);
}
.todos-badge-ping {
  animation: todos-badge-ping 3.2s cubic-bezier(0, 0, 0.2, 1) 1.4s infinite;
  background: var(--color-github-warning);
}
.todos-btn-alert { animation: todos-btn-glow 3.2s ease-in-out 1.4s infinite; }
@media (prefers-reduced-motion: reduce) {
  .todos-badge, .todos-btn-alert { animation: none; }
  .todos-btn-alert { border-color: var(--color-github-warning); }
  .todos-badge-ping { display: none; }
}
`;

// Several instances can share one popover: the clicked button becomes its anchor.
export function TodosButton({
  anchorRef,
  open,
  openCount,
  onToggle,
}: {
  anchorRef: RefObject<HTMLButtonElement | null>;
  open: boolean;
  openCount: number;
  onToggle: () => void;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  return (
    <button
      ref={buttonRef}
      type="button"
      onClick={() => {
        anchorRef.current = buttonRef.current;
        onToggle();
      }}
      className={`relative flex shrink-0 items-center justify-center rounded border border-github-border px-2.5 transition-colors ${
        open
          ? 'bg-github-bg-tertiary text-github-text-primary'
          : 'text-github-text-secondary hover:bg-github-bg-tertiary'
      } ${openCount > 0 ? 'todos-btn-alert' : ''}`}
      title={`Todos (${TODOS_SHORTCUT})`}
      aria-label={`Todos (${TODOS_SHORTCUT})`}
      aria-pressed={open}
    >
      <ListTodo size={16} />
      {openCount > 0 && (
        <>
          <style>{BADGE_CSS}</style>
          {/* key replays the pop whenever the count changes. */}
          <span
            key={openCount}
            className="todos-badge absolute -top-2 -right-2 min-w-[18px] rounded-full px-1 text-center text-[11px] leading-[18px] font-bold text-black ring-2 ring-github-bg-secondary"
          >
            <span aria-hidden className="todos-badge-ping absolute inset-0 rounded-full" />
            <span className="relative">{openCount}</span>
          </span>
        </>
      )}
    </button>
  );
}

export function TodosPopover({
  api,
  anchorRef,
  onClose,
  context,
  onOpenWorktree,
}: {
  api: TodosApi;
  anchorRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  // The selected worktree, so new todos can be tagged with it and sent to its chat.
  context?: { path: string; label: string };
  onOpenWorktree?: (path: string) => void;
}) {
  const [draft, setDraft] = useState('');
  const [attach, setAttach] = useState(true);
  const [showDone, setShowDone] = useState(false);
  const [tab, setTab] = useState<TodosTab>(readTab);
  const [position, setPosition] = useState<Position | null>(null);
  const [detached, setDetached] = useState(false);
  const draggedRef = useRef(false);
  const windowRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ dx: number; dy: number } | null>(null);
  const todos = api.todos ?? [];
  // Daily todos are routines: they live in their own tab, with a streak.
  const routines = todos.filter((todo) => todo.repeat === 'daily');
  const plain = todos.filter((todo) => todo.repeat !== 'daily');
  const open = plain.filter((todo) => !todo.done);
  const done = plain.filter((todo) => todo.done).sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0));
  const routinesLeft = routines.filter((todo) => !todo.done);
  const routinesDone = routines.filter((todo) => todo.done);

  const pickTab = (next: TodosTab) => {
    setTab(next);
    try {
      window.localStorage.setItem(TAB_KEY, next);
    } catch {
      // Ignore storage errors (private mode etc.).
    }
  };

  // Opens next to the button; re-anchored on resize unless the user dragged it away.
  useLayoutEffect(() => {
    const place = () => {
      const height = windowRef.current?.offsetHeight ?? 0;
      setPosition((current) =>
        draggedRef.current && current
          ? clamp(current, height)
          : anchoredPosition(anchorRef.current, height),
      );
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [anchorRef]);

  const startDrag = (e: PointerEvent<HTMLElement>) => {
    if ((e.target as HTMLElement).closest('button')) return;
    const rect = windowRef.current?.getBoundingClientRect();
    if (!rect) return;
    dragRef.current = { dx: e.clientX - rect.left, dy: e.clientY - rect.top };
    // Capture keeps the drag going while the pointer is over the worktree iframe.
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const drag = (e: PointerEvent<HTMLElement>) => {
    const offset = dragRef.current;
    if (!offset) return;
    draggedRef.current = true;
    setDetached(true);
    setPosition(
      clamp(
        { x: e.clientX - offset.dx, y: e.clientY - offset.dy },
        windowRef.current?.offsetHeight ?? 0,
      ),
    );
  };
  const endDrag = () => {
    dragRef.current = null;
  };

  const submit = () => {
    const text = draft.trim();
    if (text) {
      void api
        .add(
          text,
          tab === 'todos' && attach && context ? context : undefined,
          tab === 'routines' ? 'daily' : undefined,
        )
        .then(() => setDraft(''));
    }
  };

  // A small pointer toward the button while the window sits next to it.
  const anchorRect = !detached && position ? anchorRef.current?.getBoundingClientRect() : null;
  const caretSide = anchorRect && position && position.x >= anchorRect.right ? 'left' : 'top';
  const caretStyle =
    anchorRect && position
      ? caretSide === 'left'
        ? { left: -5, top: Math.max(14, anchorRect.top + anchorRect.height / 2 - position.y - 5) }
        : {
            top: -5,
            left: Math.min(
              WIDTH - 24,
              Math.max(14, anchorRect.left + anchorRect.width / 2 - position.x - 5),
            ),
          }
      : null;

  return (
    <div
      ref={windowRef}
      role="dialog"
      aria-label="Todos"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !(e.target as HTMLElement).dataset.editing) {
          e.stopPropagation();
          onClose();
        }
      }}
      className="todos-pop fixed z-50 flex max-h-[60vh] flex-col rounded-xl border border-github-border bg-[color-mix(in_srgb,var(--color-github-bg-secondary)_92%,transparent)] text-sm text-github-text-primary shadow-[0_1px_2px_rgb(0_0_0/0.06),0_8px_24px_-6px_rgb(0_0_0/0.18),0_20px_48px_-12px_rgb(0_0_0/0.14)] backdrop-blur-md"
      style={
        position
          ? { width: WIDTH, left: position.x, top: position.y }
          : { width: WIDTH, left: 0, top: 0, visibility: 'hidden' }
      }
    >
      <style>{ANIMATION_CSS}</style>
      {caretStyle && (
        <span
          aria-hidden
          className="pointer-events-none absolute h-2.5 w-2.5 rotate-45 border-github-border bg-github-bg-secondary"
          style={{
            ...caretStyle,
            borderWidth: caretSide === 'left' ? '0 0 1px 1px' : '1px 0 0 1px',
          }}
        />
      )}
      <header
        onPointerDown={startDrag}
        onPointerMove={drag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={() => {
          draggedRef.current = false;
          setDetached(false);
          setPosition(anchoredPosition(anchorRef.current, windowRef.current?.offsetHeight ?? 0));
        }}
        className="group/header flex cursor-grab items-center gap-2 px-4 pt-3 pb-2 select-none active:cursor-grabbing"
        title="Drag to move, double-click to put back next to the button"
      >
        <span
          aria-hidden
          className="grid grid-cols-2 gap-[2px] opacity-40 transition-opacity group-hover/header:opacity-80"
        >
          {Array.from({ length: 6 }, (_, i) => (
            <span key={i} className="h-[3px] w-[3px] rounded-full bg-github-text-muted" />
          ))}
        </span>
        <span className="text-[13px] font-semibold tracking-tight">Todos</span>
        <span className="text-xs text-github-text-muted">
          {tab === 'todos'
            ? `${open.length} open`
            : `${routinesDone.length}/${routines.length} today`}
        </span>
        <button
          type="button"
          onClick={onClose}
          className="ml-auto rounded-md p-1 text-github-text-muted transition-colors hover:bg-github-bg-tertiary hover:text-github-text-primary"
          title={`Close (Esc or ${TODOS_SHORTCUT})`}
          aria-label="Close todos"
        >
          <X size={14} />
        </button>
      </header>

      <div className="mx-3 mb-2 flex rounded-lg bg-github-bg-primary/60 p-0.5 text-xs">
        {(
          [
            ['todos', 'Todos'],
            ['routines', 'Routines'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => pickTab(key)}
            aria-pressed={tab === key}
            className={`flex flex-1 items-center justify-center gap-1 rounded-md py-1 transition-colors ${
              tab === key
                ? 'bg-github-bg-tertiary font-medium text-github-text-primary shadow-sm'
                : 'text-github-text-muted hover:text-github-text-primary'
            }`}
          >
            {key === 'routines' && <Flame size={11} className="text-github-warning" />}
            {label}
            {key === 'todos' && open.length > 0 && (
              <span className="text-github-text-muted">· {open.length}</span>
            )}
            {key === 'routines' && routinesLeft.length > 0 && (
              <span className="text-github-text-muted">· {routinesLeft.length} left</span>
            )}
          </button>
        ))}
      </div>

      <form
        className="px-3 pb-2"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div className="relative">
          <Plus
            size={14}
            className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-github-text-muted"
          />
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={
              tab === 'routines' ? 'Add a daily routine, press Enter' : 'Add a todo, press Enter'
            }
            className="w-full rounded-full border border-github-border bg-github-bg-primary py-1.5 pr-3 pl-8 text-sm transition-shadow placeholder:text-github-text-muted focus:border-github-accent focus:ring-2 focus:ring-[color-mix(in_srgb,var(--color-github-accent)_30%,transparent)] focus:outline-none"
            autoFocus
          />
        </div>
        {context && tab === 'todos' && (
          <button
            type="button"
            onClick={() => setAttach((value) => !value)}
            aria-pressed={attach}
            className={`mt-1.5 ml-2 max-w-full truncate rounded-full border px-2 py-0.5 text-[11px] transition-colors ${
              attach
                ? 'border-github-accent/50 bg-[color-mix(in_srgb,var(--color-github-accent)_12%,transparent)] text-github-accent'
                : 'border-github-border text-github-text-muted line-through opacity-70'
            }`}
            title={
              attach
                ? 'New todos are tagged with this worktree; click to untag'
                : 'Click to tag new todos with this worktree'
            }
          >
            for {context.label}
          </button>
        )}
        {api.error && <p className="mt-1.5 px-2 text-xs text-github-danger">{api.error}</p>}
      </form>

      <div className="min-h-0 flex-1 overflow-y-auto pb-2">
        {api.todos === null && <p className="px-4 py-3 text-xs text-github-text-muted">Loading…</p>}
        {api.todos !== null && tab === 'todos' && open.length === 0 && (
          <div className="flex flex-col items-center gap-1.5 px-4 py-6 text-github-text-muted">
            <ListTodo size={20} className="opacity-60" />
            <p className="text-xs">Nothing on your plate.</p>
          </div>
        )}
        {api.todos !== null && tab === 'routines' && routines.length === 0 && (
          <div className="flex flex-col items-center gap-1.5 px-4 py-6 text-github-text-muted">
            <Flame size={20} className="opacity-60" />
            <p className="px-4 text-center text-xs">
              No routines yet. Add one above, or press the repeat icon on a todo. Each day you
              finish one grows its streak.
            </p>
          </div>
        )}
        {tab === 'routines' && (
          <ul className="px-1.5">
            {/* Still-to-do first; the ones finished today sink below, checked. */}
            {[...routinesLeft, ...routinesDone].map((todo) => (
              <TodoRow
                key={todo.id}
                todo={todo}
                api={api}
                context={context}
                onOpenWorktree={onOpenWorktree}
              />
            ))}
          </ul>
        )}
        {tab === 'todos' && (
          <ul className="px-1.5">
            {open.map((todo) => (
              <TodoRow
                key={todo.id}
                todo={todo}
                api={api}
                context={context}
                onOpenWorktree={onOpenWorktree}
              />
            ))}
          </ul>
        )}

        {tab === 'todos' && done.length > 0 && (
          <div className="mx-3 mt-1 border-t border-github-border pt-1">
            <div className="flex items-center gap-1 px-1 py-1 text-xs">
              <button
                type="button"
                onClick={() => setShowDone((value) => !value)}
                aria-expanded={showDone}
                className="flex items-center gap-1 rounded text-github-text-muted transition-colors hover:text-github-text-primary"
              >
                <ChevronRight
                  size={12}
                  className={`transition-transform duration-150 ${showDone ? 'rotate-90' : ''}`}
                />
                Done · {done.length}
              </button>
              <button
                type="button"
                onClick={() => {
                  if (window.confirm(`Delete ${done.length} done todo(s)?`)) {
                    void api.remove(done.map((todo) => todo.id));
                  }
                }}
                className="ml-auto rounded px-1.5 py-0.5 text-github-text-muted transition-colors hover:bg-github-bg-tertiary hover:text-github-danger"
              >
                Clear done
              </button>
            </div>
            {showDone && (
              <ul className="-mx-1.5">
                {done.map((todo) => (
                  <TodoRow
                    key={todo.id}
                    todo={todo}
                    api={api}
                    context={context}
                    onOpenWorktree={onOpenWorktree}
                  />
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function TodoRow({
  todo,
  api,
  context,
  onOpenWorktree,
}: {
  todo: HubTodo;
  api: TodosApi;
  context?: { path: string; label: string };
  onOpenWorktree?: (path: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [sending, setSending] = useState(false);
  const [showContext, setShowContext] = useState(false);
  const [text, setText] = useState(todo.text);
  // Sends to the todo's own worktree; an untagged todo goes to the selected one.
  const sendTarget = todo.worktree ?? context;

  const save = () => {
    setEditing(false);
    const next = text.trim();
    if (next && next !== todo.text) void api.update(todo.id, { text: next });
    else setText(todo.text);
  };

  const send = async () => {
    if (!sendTarget || sending) return;
    setSending(true);
    const path = await api.send(todo.id, sendTarget.path);
    setSending(false);
    if (path) onOpenWorktree?.(path);
  };

  return (
    <li className="todos-item-in group flex items-start gap-2.5 rounded-lg px-2.5 py-1.5 transition-colors hover:bg-github-bg-tertiary/60">
      <button
        type="button"
        role="checkbox"
        aria-checked={todo.done}
        onClick={() => void api.update(todo.id, { done: !todo.done })}
        className={`mt-[3px] flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-all duration-200 focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--color-github-accent)_40%,transparent)] focus-visible:outline-none ${
          todo.done
            ? 'border-github-accent bg-github-accent text-white'
            : 'border-github-text-muted hover:border-github-accent'
        }`}
        aria-label={todo.done ? 'Mark as not done' : 'Mark as done'}
      >
        <Check
          size={10}
          strokeWidth={3}
          className={`transition-all duration-200 ${todo.done ? 'scale-100 opacity-100' : 'scale-50 opacity-0'}`}
        />
      </button>
      {editing ? (
        <input
          value={text}
          data-editing="true"
          onChange={(e) => setText(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === 'Enter') save();
            if (e.key === 'Escape') {
              e.stopPropagation();
              setText(todo.text);
              setEditing(false);
            }
          }}
          className="min-w-0 flex-1 rounded-md border border-github-accent bg-github-bg-primary px-1.5 py-0.5 text-sm focus:outline-none"
          autoFocus
        />
      ) : (
        <span className="flex min-w-0 flex-1 flex-col items-start">
          <span
            onDoubleClick={() => setEditing(true)}
            className={`min-w-0 leading-relaxed break-words transition-all duration-300 ${
              todo.done ? 'text-github-text-muted line-through opacity-60' : ''
            }`}
            title={`Added ${timeAgo(todo.createdAt)} ago. Double-click to edit`}
          >
            {todo.text}
          </span>
          {(todo.worktree || todo.source === 'ai' || todo.context || todo.repeat) && (
            <span className="flex max-w-full flex-wrap items-center gap-1">
              {todo.repeat === 'daily' &&
                ((todo.streak ?? 0) > 0 ? (
                  <span
                    className="flex items-center gap-0.5 rounded-full border border-[color-mix(in_srgb,var(--color-github-warning)_50%,var(--color-github-border))] bg-[color-mix(in_srgb,var(--color-github-warning)_10%,transparent)] px-1.5 text-[10px] font-medium text-github-warning"
                    title={`${todo.streak} day streak (best ${todo.bestStreak ?? todo.streak}). A missed day resets it.`}
                  >
                    <Flame size={9} /> {todo.streak}
                  </span>
                ) : (
                  <span
                    className="flex items-center gap-0.5 rounded-full border border-github-border px-1.5 text-[10px] text-github-text-muted"
                    title={
                      (todo.bestStreak ?? 0) > 0
                        ? `Comes back every day; finish it today to start a streak (best so far ${todo.bestStreak})`
                        : 'Comes back every day; finish it today to start a streak'
                    }
                  >
                    <Repeat size={9} /> daily
                  </span>
                ))}
              {todo.source === 'ai' && (
                <span
                  className="flex items-center gap-0.5 rounded-full border border-github-border px-1.5 text-[10px] text-github-text-muted"
                  title="Added by a Claude chat"
                >
                  <Sparkles size={9} /> AI
                </span>
              )}
              {todo.worktree && (
                <button
                  type="button"
                  onClick={() => onOpenWorktree?.(todo.worktree?.path ?? '')}
                  className="max-w-full truncate rounded-full border border-github-border px-1.5 text-[10px] text-github-text-muted transition-colors hover:border-github-accent hover:text-github-accent"
                  title={`Open ${todo.worktree.label}`}
                >
                  {todo.worktree.label}
                </button>
              )}
              {todo.context && (
                <button
                  type="button"
                  onClick={() => setShowContext((value) => !value)}
                  aria-expanded={showContext}
                  className="rounded-full border border-github-border px-1.5 text-[10px] text-github-text-muted transition-colors hover:border-github-accent hover:text-github-accent"
                  title="Notes saved with this todo; sent along when it goes to a chat"
                >
                  {showContext ? 'hide context' : 'context'}
                </button>
              )}
            </span>
          )}
          {todo.context && showContext && (
            <p className="mt-1 max-h-40 w-full overflow-y-auto rounded-md bg-github-bg-primary/60 px-2 py-1 text-[11px] leading-relaxed break-words whitespace-pre-wrap text-github-text-muted">
              {todo.context}
            </p>
          )}
        </span>
      )}
      {!editing && (
        <span className="mt-0.5 flex shrink-0 gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
          {sendTarget && !todo.done && (
            <button
              type="button"
              onClick={() => void send()}
              disabled={sending}
              className="rounded p-1 text-github-text-muted transition-colors hover:text-github-accent disabled:opacity-60"
              title={`Send to Claude in ${sendTarget.label}`}
              aria-label={`Send to Claude in ${sendTarget.label}`}
            >
              {sending ? <Loader2 size={12} className="animate-spin" /> : <Send size={12} />}
            </button>
          )}
          <button
            type="button"
            onClick={() =>
              void api.update(todo.id, { repeat: todo.repeat === 'daily' ? null : 'daily' })
            }
            aria-pressed={todo.repeat === 'daily'}
            className={`rounded p-1 transition-colors ${
              todo.repeat === 'daily'
                ? 'text-github-accent'
                : 'text-github-text-muted hover:text-github-accent'
            }`}
            title={todo.repeat === 'daily' ? 'Stop repeating daily' : 'Repeat daily'}
            aria-label={todo.repeat === 'daily' ? 'Stop repeating daily' : 'Repeat daily'}
          >
            <Repeat size={12} />
          </button>
          <button
            type="button"
            onClick={() => setEditing(true)}
            className="rounded p-1 text-github-text-muted transition-colors hover:text-github-accent"
            title="Edit"
            aria-label="Edit todo"
          >
            <Pencil size={12} />
          </button>
          <button
            type="button"
            onClick={() => void api.remove([todo.id])}
            className="rounded p-1 text-github-text-muted transition-colors hover:text-github-danger"
            title="Delete"
            aria-label="Delete todo"
          >
            <Trash2 size={12} />
          </button>
        </span>
      )}
    </li>
  );
}
