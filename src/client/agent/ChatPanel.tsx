import {
  ArrowUp,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  CircleDot,
  Copy,
  FoldVertical,
  ImagePlus,
  Leaf,
  Loader2,
  MessageSquarePlus,
  ShieldAlert,
  Square,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';

import {
  AGENT_IMAGE_MAX_BASE64,
  AGENT_IMAGE_MAX_COUNT,
  AGENT_IMAGE_MEDIA_TYPES,
  NEXT_LEAN,
  type AgentImageAttachment,
  type AgentModel,
  type AgentPermissionMode,
} from '../../types/agent';
import {
  COMMENT_REMARK_PLUGINS,
  getCommentMarkdownComponents,
  transformCommentUrl,
} from '../components/CommentBodyRenderer';
import type { AppearanceSettings } from '../components/SettingsModal';
import { copyTextToClipboard } from '../utils/clipboard';

import { pendingPermissions, type ChatItem } from './agentReducer';
import { editPreviews, relativePath, summarizeTool, todoEntries } from './toolDisplay';
import type { AgentSessionApi } from './useAgentSession';

export const CHAT_PANEL_MIN_WIDTH = 320;
export const CHAT_PANEL_MAX_WIDTH = 900;
export const CHAT_PANEL_DEFAULT_WIDTH = 440;

// All models the chat offers have a 1M-token context window.
const CONTEXT_WINDOW = 1_000_000;

function formatTokens(tokens: number): string {
  return tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens);
}

const MODES: { value: AgentPermissionMode; label: string; hint: string }[] = [
  { value: 'default', label: 'Ask first', hint: 'Claude asks before edits and commands' },
  {
    value: 'auto',
    label: 'Auto',
    hint: 'A safety classifier approves routine actions and asks you only when unsure',
  },
  { value: 'acceptEdits', label: 'Auto-accept edits', hint: 'File edits apply without asking' },
  { value: 'plan', label: 'Plan', hint: 'Claude only reads and proposes a plan' },
  { value: 'bypassPermissions', label: 'Bypass', hint: 'Never asks. Use with care' },
];

// Shown until the server reports the account's models (after the first query starts).
const FALLBACK_MODELS: AgentModel[] = [
  { value: 'opus', label: 'Opus' },
  { value: 'sonnet', label: 'Sonnet' },
  { value: 'haiku', label: 'Haiku' },
];

// The picker row for the session's model, which may be an alias ("opus") or a full id.
function selectedModel(models: AgentModel[], model: string | undefined): string {
  const match =
    models.find((row) => row.value === model || row.resolvedModel === model) ??
    models.find((row) => model?.includes(row.value));
  return match?.value ?? models[0]?.value ?? '';
}

// An image pasted, dropped or picked for the next message, with an id for its remove button.
interface PendingImage extends AgentImageAttachment {
  id: string;
}

function isChatImage(file: File): boolean {
  return (AGENT_IMAGE_MEDIA_TYPES as string[]).includes(file.type);
}

async function readChatImages(
  files: readonly File[],
): Promise<{ images: PendingImage[]; error?: string }> {
  const images: PendingImage[] = [];
  let error: string | undefined;
  for (const file of files) {
    if (!isChatImage(file)) {
      error = 'Only PNG, JPEG, GIF or WebP images can be attached';
      continue;
    }
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(new Error('Could not read the image'));
      reader.readAsDataURL(file);
    });
    const data = dataUrl.slice(dataUrl.indexOf(',') + 1);
    if (data.length > AGENT_IMAGE_MAX_BASE64) {
      error = `${file.name || 'An image'} is over the 5MB limit`;
      continue;
    }
    images.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      mediaType: file.type as AgentImageAttachment['mediaType'],
      data,
    });
  }
  return { images, ...(error ? { error } : {}) };
}

const STARTERS = [
  'Review this diff and leave inline comments on anything wrong',
  'Explain what changed and why it matters',
  'Write tests for these changes and run them',
  'Write a commit message for these changes',
];

interface ChatPanelProps {
  agent: AgentSessionApi;
  diffContext: string;
  diffFiles: ReadonlySet<string>;
  onOpenFile: (path: string) => void;
  // Absent when the chat is all there is (the hub's chat-only view): no close button.
  onClose?: () => void;
  syntaxTheme?: AppearanceSettings['syntaxTheme'];
  // Absent: fill the available width.
  width?: number;
  // Text pushed in from elsewhere (e.g. "Ask Claude" on a comment thread).
  draftRequest?: { text: string; nonce: number } | null;
}

function Markdown({
  text,
  syntaxTheme,
}: {
  text: string;
  syntaxTheme?: AppearanceSettings['syntaxTheme'];
}) {
  const components = useMemo(() => getCommentMarkdownComponents(syntaxTheme), [syntaxTheme]);
  return (
    <div className="text-sm leading-6 text-github-text-primary break-words">
      <ReactMarkdown
        remarkPlugins={COMMENT_REMARK_PLUGINS}
        urlTransform={transformCommentUrl}
        components={components}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function EditPreviewBlock({ name, input }: { name: string; input: Record<string, unknown> }) {
  const previews = editPreviews(name, input);
  if (previews.length === 0) return null;
  return (
    <div className="mt-1 max-h-72 overflow-auto rounded border border-github-border font-mono text-xs leading-5">
      {previews.map((preview, index) => (
        <div key={index} className={index > 0 ? 'border-t border-github-border' : ''}>
          {preview.removed &&
            preview.removed.split('\n').map((line, i) => (
              <div key={`r${i}`} className="bg-diff-deletion-bg px-2 whitespace-pre">
                - {line}
              </div>
            ))}
          {preview.added &&
            preview.added.split('\n').map((line, i) => (
              <div key={`a${i}`} className="bg-diff-addition-bg px-2 whitespace-pre">
                + {line}
              </div>
            ))}
        </div>
      ))}
    </div>
  );
}

function ToolItem({
  item,
  cwd,
  diffFiles,
  onOpenFile,
}: {
  item: Extract<ChatItem, { kind: 'tool' }>;
  cwd?: string;
  diffFiles: ReadonlySet<string>;
  onOpenFile: (path: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const summary = summarizeTool(item.name, item.input, cwd);
  const todos = item.name === 'TodoWrite' ? todoEntries(item.input) : [];
  const status = !item.result ? 'running' : item.result.isError ? 'error' : 'done';
  const canJump = summary.filePath !== undefined && diffFiles.has(summary.filePath);
  const command = item.name === 'Bash' ? item.input.command : undefined;

  return (
    <div className={`text-xs ${item.parentId ? 'ml-4 border-l border-github-border pl-2' : ''}`}>
      <div className="flex items-center gap-1.5 min-w-0">
        <button
          type="button"
          onClick={() => setOpen((prev) => !prev)}
          className="flex items-center gap-1.5 min-w-0 text-github-text-secondary hover:text-github-text-primary"
          title={open ? 'Hide details' : 'Show details'}
        >
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <CircleDot
            size={10}
            className={
              status === 'running'
                ? 'text-github-warning animate-pulse'
                : status === 'error'
                  ? 'text-github-danger'
                  : 'text-github-accent'
            }
          />
          <span className="font-semibold text-github-text-primary">{summary.label}</span>
        </button>
        {summary.detail &&
          (canJump && summary.filePath ? (
            <button
              type="button"
              onClick={() => summary.filePath && onOpenFile(summary.filePath)}
              className="truncate font-mono text-github-info hover:underline"
              title="Show in diff"
            >
              {summary.detail}
            </button>
          ) : (
            <span className="truncate font-mono text-github-text-secondary" title={summary.detail}>
              {summary.detail}
            </span>
          ))}
      </div>
      {todos.length > 0 && (
        <ul className="mt-1 ml-5 space-y-0.5">
          {todos.map((todo, index) => (
            <li
              key={index}
              className={
                todo.status === 'completed'
                  ? 'text-github-text-muted line-through'
                  : todo.status === 'in_progress'
                    ? 'text-github-text-primary font-medium'
                    : 'text-github-text-secondary'
              }
            >
              {todo.status === 'completed' ? '☑' : todo.status === 'in_progress' ? '▸' : '☐'}{' '}
              {todo.content}
            </li>
          ))}
        </ul>
      )}
      {open && (
        <div className="mt-1 ml-5 space-y-1">
          {typeof command === 'string' && (
            <pre className="rounded border border-github-border bg-github-bg-secondary p-2 overflow-x-auto whitespace-pre-wrap font-mono">
              $ {command}
            </pre>
          )}
          <EditPreviewBlock name={item.name} input={item.input} />
          {!['Bash', 'Edit', 'MultiEdit', 'Write', 'TodoWrite'].includes(item.name) && (
            <pre className="rounded border border-github-border bg-github-bg-secondary p-2 overflow-x-auto font-mono text-github-text-secondary">
              {JSON.stringify(item.input, null, 2)}
            </pre>
          )}
          {item.result && (
            <pre
              className={`max-h-64 overflow-auto rounded border p-2 font-mono whitespace-pre-wrap ${
                item.result.isError
                  ? 'border-github-danger text-github-danger'
                  : 'border-github-border text-github-text-secondary'
              } bg-github-bg-secondary`}
            >
              {item.result.content || '(no output)'}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

function QuestionForm({
  item,
  onAnswer,
  onDeny,
}: {
  item: Extract<ChatItem, { kind: 'permission' }>;
  onAnswer: (answers: Record<string, string>) => void;
  onDeny: () => void;
}) {
  const questions = item.questions ?? [];
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, string>>({});

  const toggle = (question: string, label: string, multi: boolean) => {
    setPicked((prev) => {
      const current = prev[question] ?? [];
      if (!multi) return { ...prev, [question]: [label] };
      return {
        ...prev,
        [question]: current.includes(label)
          ? current.filter((value) => value !== label)
          : [...current, label],
      };
    });
  };

  const answers = Object.fromEntries(
    questions.map((q) => {
      const values = [...(picked[q.question] ?? [])];
      const extra = other[q.question]?.trim();
      if (extra) values.push(extra);
      return [q.question, values.join(', ')];
    }),
  );
  const complete = questions.every((q) => answers[q.question]);

  return (
    <div className="space-y-3">
      {questions.map((q) => (
        <div key={q.question} className="space-y-1.5">
          <div className="text-sm text-github-text-primary">
            {q.header && (
              <span className="mr-2 rounded bg-github-bg-tertiary px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-github-text-secondary">
                {q.header}
              </span>
            )}
            {q.question}
          </div>
          {q.options.map((option) => {
            const selected = (picked[q.question] ?? []).includes(option.label);
            return (
              <button
                key={option.label}
                type="button"
                onClick={() => toggle(q.question, option.label, q.multiSelect === true)}
                className={`block w-full rounded border px-2 py-1.5 text-left text-xs transition-colors ${
                  selected
                    ? 'border-github-info bg-github-info/10 text-github-text-primary'
                    : 'border-github-border text-github-text-secondary hover:bg-github-bg-tertiary'
                }`}
              >
                <div className="font-medium text-github-text-primary">{option.label}</div>
                {option.description && <div>{option.description}</div>}
              </button>
            );
          })}
          <input
            value={other[q.question] ?? ''}
            onChange={(e) => setOther((prev) => ({ ...prev, [q.question]: e.target.value }))}
            placeholder="Other…"
            className="w-full rounded border border-github-border bg-github-bg-primary px-2 py-1 text-xs text-github-text-primary"
          />
        </div>
      ))}
      <div className="flex gap-2">
        <button
          type="button"
          disabled={!complete}
          onClick={() => onAnswer(answers)}
          className="rounded bg-github-accent px-3 py-1 text-xs font-medium text-white disabled:opacity-40"
        >
          Answer
        </button>
        <button
          type="button"
          onClick={onDeny}
          className="rounded border border-github-border px-3 py-1 text-xs text-github-text-secondary hover:bg-github-bg-tertiary"
        >
          Skip
        </button>
      </div>
    </div>
  );
}

function PermissionCard({
  item,
  agent,
  cwd,
  syntaxTheme,
}: {
  item: Extract<ChatItem, { kind: 'permission' }>;
  agent: AgentSessionApi;
  cwd?: string;
  syntaxTheme?: AppearanceSettings['syntaxTheme'];
}) {
  const [feedback, setFeedback] = useState('');
  const summary = summarizeTool(item.toolName, item.input, cwd);
  const decide = (decision: Parameters<AgentSessionApi['decide']>[0]) => {
    agent.decide(decision).catch((error: unknown) => console.error(error));
  };
  const deny = () =>
    decide({
      requestId: item.id,
      decision: 'deny',
      ...(feedback.trim() ? { message: feedback.trim() } : {}),
    });

  if (item.resolved) {
    return (
      <div className="text-xs text-github-text-muted">
        {item.resolved === 'allowed' ? '✓ Allowed' : '✕ Denied'}: {summary.label}
        {summary.detail ? ` ${summary.detail}` : ''}
      </div>
    );
  }

  const isPlan = item.toolName === 'ExitPlanMode';
  const isQuestion = item.toolName === 'AskUserQuestion' && item.questions;
  const command = item.toolName === 'Bash' ? item.input.command : undefined;
  const plan = isPlan ? item.input.plan : undefined;

  return (
    <div className="rounded-md border border-github-warning/60 bg-github-warning/5 p-3 space-y-2">
      <div className="flex items-center gap-1.5 text-xs font-semibold text-github-warning">
        <ShieldAlert size={14} />
        {isQuestion
          ? 'Claude has a question'
          : isPlan
            ? 'Claude proposes a plan'
            : `Allow ${summary.label.toLowerCase()}${summary.detail ? '' : ` (${item.toolName})`}?`}
      </div>
      {isQuestion ? (
        <QuestionForm
          item={item}
          onAnswer={(answers) => decide({ requestId: item.id, decision: 'answer', answers })}
          onDeny={deny}
        />
      ) : (
        <>
          {typeof plan === 'string' && <Markdown text={plan} syntaxTheme={syntaxTheme} />}
          {typeof command === 'string' ? (
            <pre className="rounded border border-github-border bg-github-bg-secondary p-2 text-xs font-mono whitespace-pre-wrap text-github-text-primary">
              $ {command}
            </pre>
          ) : (
            summary.detail && (
              <div className="font-mono text-xs text-github-text-primary break-all">
                {summary.detail}
              </div>
            )
          )}
          <EditPreviewBlock name={item.toolName} input={item.input} />
          {item.reason && <div className="text-xs text-github-text-secondary">{item.reason}</div>}
          <div className="flex flex-wrap gap-2">
            {isPlan ? (
              <>
                <button
                  type="button"
                  onClick={() => {
                    decide({ requestId: item.id, decision: 'allow' });
                    agent.setMode('acceptEdits').catch(() => {});
                  }}
                  className="rounded bg-github-accent px-3 py-1 text-xs font-medium text-white"
                >
                  Approve, auto-accept edits
                </button>
                <button
                  type="button"
                  onClick={() => {
                    decide({ requestId: item.id, decision: 'allow' });
                    agent.setMode('default').catch(() => {});
                  }}
                  className="rounded border border-github-border px-3 py-1 text-xs text-github-text-primary hover:bg-github-bg-tertiary"
                >
                  Approve, ask per edit
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  autoFocus
                  onClick={() => decide({ requestId: item.id, decision: 'allow' })}
                  className="rounded bg-github-accent px-3 py-1 text-xs font-medium text-white"
                >
                  Allow
                </button>
                {item.canAlwaysAllow && (
                  <button
                    type="button"
                    onClick={() => decide({ requestId: item.id, decision: 'always' })}
                    className="rounded border border-github-border px-3 py-1 text-xs text-github-text-primary hover:bg-github-bg-tertiary"
                    title="Allow this kind of call for the rest of the session"
                  >
                    Always allow
                  </button>
                )}
              </>
            )}
            <button
              type="button"
              onClick={deny}
              className="rounded border border-github-border px-3 py-1 text-xs text-github-danger hover:bg-github-bg-tertiary"
            >
              {isPlan ? 'Keep planning' : 'Deny'}
            </button>
          </div>
          <input
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && feedback.trim()) deny();
            }}
            placeholder={
              isPlan ? 'What should change in the plan?' : 'Or tell Claude what to do instead…'
            }
            className="w-full rounded border border-github-border bg-github-bg-primary px-2 py-1 text-xs text-github-text-primary"
          />
        </>
      )}
    </div>
  );
}

function ItemView({
  item,
  agent,
  cwd,
  diffFiles,
  onOpenFile,
  syntaxTheme,
}: {
  item: ChatItem;
  agent: AgentSessionApi;
  cwd?: string;
  diffFiles: ReadonlySet<string>;
  onOpenFile: (path: string) => void;
  syntaxTheme?: AppearanceSettings['syntaxTheme'];
}) {
  switch (item.kind) {
    case 'user':
      return (
        <div className="ml-6 rounded-lg bg-github-bg-tertiary px-3 py-2 text-sm whitespace-pre-wrap break-words text-github-text-primary">
          {item.images && item.images.length > 0 && (
            <span className="mb-1.5 flex flex-wrap gap-1.5">
              {item.images.map((image, index) => (
                <img
                  key={index}
                  src={`data:${image.mediaType};base64,${image.data}`}
                  alt={`Attached image ${index + 1}`}
                  className="max-h-40 max-w-full rounded border border-github-border"
                />
              ))}
            </span>
          )}
          {item.text}
        </div>
      );
    case 'text':
      return item.parentId ? (
        <div className="ml-4 border-l border-github-border pl-2 text-xs text-github-text-secondary whitespace-pre-wrap">
          {item.text}
        </div>
      ) : (
        <Markdown text={item.text} syntaxTheme={syntaxTheme} />
      );
    case 'thinking':
      return (
        <details className="text-xs text-github-text-muted">
          <summary className="cursor-pointer select-none">Thinking</summary>
          <div className="mt-1 whitespace-pre-wrap">{item.text}</div>
        </details>
      );
    case 'tool':
      return <ToolItem item={item} cwd={cwd} diffFiles={diffFiles} onOpenFile={onOpenFile} />;
    case 'permission':
      return <PermissionCard item={item} agent={agent} cwd={cwd} syntaxTheme={syntaxTheme} />;
    case 'result':
      return (
        <div
          className={`text-[11px] ${item.ok ? 'text-github-text-muted' : 'text-github-danger'}`}
          title={item.error}
        >
          {item.ok ? 'Done' : 'Stopped'} in {formatDuration(item.durationMs)}
          {item.costUsd !== undefined ? ` · $${item.costUsd.toFixed(3)}` : ''}
          {item.error ? ` · ${item.error.split('\n')[0]}` : ''}
        </div>
      );
    case 'error':
      return (
        <div className="rounded border border-github-danger px-2 py-1 text-xs text-github-danger whitespace-pre-wrap">
          {item.text}
        </div>
      );
  }
}

export function ChatPanel({
  agent,
  diffContext,
  diffFiles,
  onOpenFile,
  onClose,
  syntaxTheme,
  width,
  draftRequest,
}: ChatPanelProps) {
  const { view } = agent;
  const models = view.models.length > 0 ? view.models : FALLBACK_MODELS;
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<PendingImage[]>([]);
  const [sendError, setSendError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const addImageFiles = (files: readonly File[]) => {
    void readChatImages(files).then(({ images, error }) => {
      setSendError(error ?? null);
      if (images.length > 0) {
        setAttachments((current) => {
          const next = [...current, ...images];
          if (next.length > AGENT_IMAGE_MAX_COUNT) {
            setSendError(`At most ${AGENT_IMAGE_MAX_COUNT} images per message`);
          }
          return next.slice(0, AGENT_IMAGE_MAX_COUNT);
        });
      }
    });
  };
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const isRunning = view.state === 'running';
  const waiting = pendingPermissions(view).length > 0;

  // "Ask Claude" sends straight away (queued if Claude is busy), leaving any half-typed
  // draft alone; if the send fails, the text lands in the box to retry.
  const handledRequestRef = useRef<number | null>(null);
  useEffect(() => {
    if (!draftRequest || handledRequestRef.current === draftRequest.nonce) return;
    handledRequestRef.current = draftRequest.nonce;
    stickToBottomRef.current = true;
    setSendError(null);
    agent.send(draftRequest.text, diffContext).catch((error: unknown) => {
      setSendError(error instanceof Error ? error.message : 'Failed to send');
      setDraft((prev) => (prev.trim() ? `${prev}\n\n${draftRequest.text}` : draftRequest.text));
      inputRef.current?.focus();
    });
  }, [draftRequest, agent, diffContext]);

  useEffect(() => {
    const element = scrollRef.current;
    if (element && stickToBottomRef.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [view.items, view.streaming]);

  const submit = (text: string) => {
    if (!text.trim() && attachments.length === 0) return;
    stickToBottomRef.current = true;
    setSendError(null);
    const images = attachments.map(({ mediaType, data }) => ({ mediaType, data }));
    agent
      .send(text, diffContext, images.length > 0 ? images : undefined)
      .then(() => {
        setDraft('');
        setAttachments([]);
      })
      .catch((error: unknown) =>
        setSendError(error instanceof Error ? error.message : 'Failed to send'),
      );
  };

  const resumeCommand = view.sessionId
    ? `cd ${view.cwd ?? '.'} && claude --resume ${view.sessionId}`
    : '';

  return (
    <section
      className={`flex h-full flex-col bg-github-bg-primary border-l border-github-border ${
        width === undefined ? 'w-full min-w-0' : ''
      }`}
      style={width === undefined ? undefined : { width: `${width}px` }}
      aria-label="Claude chat"
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-github-border bg-github-bg-secondary px-3 py-2">
        <Bot size={16} className="text-github-text-secondary" />
        <span className="text-sm font-semibold text-github-text-primary">Claude</span>
        <span
          className={`h-2 w-2 rounded-full ${
            !agent.connected
              ? 'bg-github-danger'
              : waiting
                ? 'bg-github-warning'
                : isRunning
                  ? 'bg-github-warning animate-pulse'
                  : 'bg-github-accent'
          }`}
          title={
            !agent.active
              ? 'Open in another tab'
              : !agent.connected
                ? 'Disconnected from difit server'
                : waiting
                  ? 'Waiting for you'
                  : isRunning
                    ? 'Working'
                    : 'Idle'
          }
        />
        {view.model && (
          <span className="truncate text-xs text-github-text-muted" title={view.model}>
            {view.model}
          </span>
        )}
        <button
          type="button"
          onClick={() => void agent.setLean(NEXT_LEAN[view.lean])}
          className={`flex shrink-0 items-center gap-1 rounded px-1 text-xs hover:bg-github-bg-tertiary ${
            view.lean === 'off' ? 'text-github-text-muted' : 'text-github-accent'
          }`}
          title={`Lean mode: ${view.lean}. Nudges Claude to write the least code (off, lite, full). Click to change; applies from the next message.`}
          aria-label={`Lean mode ${view.lean}`}
        >
          <Leaf size={12} /> {view.lean}
        </button>
        {view.personas.length > 0 && (
          <select
            value={view.persona}
            onChange={(event) => void agent.setPersona(event.target.value)}
            className={`max-w-28 shrink-0 truncate rounded border-none bg-transparent px-1 text-xs hover:bg-github-bg-tertiary ${
              view.persona === 'none' ? 'text-github-text-muted' : 'text-github-accent'
            }`}
            title={`Persona: ${
              view.personas.find((persona) => persona.name === view.persona)?.description ??
              (view.persona === 'auto'
                ? 'picked from your first message, like the model'
                : 'none, plain Claude Code')
            }. Applies from the next message.`}
            aria-label="Persona"
          >
            <option value="auto">auto persona</option>
            <option value="none">no persona</option>
            {view.personas.map((persona) => (
              <option key={persona.name} value={persona.name}>
                {persona.name}
              </option>
            ))}
          </select>
        )}
        {view.tokens !== undefined && (
          <span
            className="shrink-0 text-xs text-github-text-muted tabular-nums"
            title={`Context used: ${view.tokens.toLocaleString()} of 1M tokens`}
          >
            {formatTokens(view.tokens)} · {Math.round((view.tokens / CONTEXT_WINDOW) * 100)}%
          </span>
        )}
        {view.tokens === undefined && view.compacted && (
          <span
            className="shrink-0 text-xs text-github-text-muted"
            title="The conversation was summarized; its new size shows after the next message"
          >
            compacted
          </span>
        )}
        {view.tokens !== undefined && !isRunning && (
          <button
            type="button"
            onClick={() => void agent.compact()}
            className="shrink-0 rounded p-1 text-github-text-secondary hover:bg-github-bg-tertiary hover:text-github-text-primary"
            title="Compact: summarize the conversation to free context"
          >
            <FoldVertical size={13} />
          </button>
        )}
        <div className="ml-auto flex items-center gap-1">
          {resumeCommand && (
            <button
              type="button"
              onClick={() => {
                void copyTextToClipboard(resumeCommand).then(() => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                });
              }}
              className="rounded p-1.5 text-github-text-secondary hover:bg-github-bg-tertiary hover:text-github-text-primary"
              title={`Copy "${resumeCommand}" to continue in the terminal`}
            >
              {copied ? <Check size={14} /> : <Copy size={14} />}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              if (view.items.length === 0 || window.confirm('Start a new conversation?')) {
                void agent.reset();
              }
            }}
            className="rounded p-1.5 text-github-text-secondary hover:bg-github-bg-tertiary hover:text-github-text-primary"
            title="New conversation"
          >
            <MessageSquarePlus size={14} />
          </button>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="rounded p-1.5 text-github-text-secondary hover:bg-github-bg-tertiary hover:text-github-text-primary"
              title="Hide chat"
            >
              <X size={14} />
            </button>
          )}
        </div>
      </div>

      {!agent.active && (
        <div className="flex items-center gap-2 border-b border-github-border bg-github-bg-secondary px-3 py-2 text-xs text-github-text-secondary">
          <span>This chat is open in another difit tab.</span>
          <button
            type="button"
            onClick={agent.claim}
            className="ml-auto rounded bg-github-accent px-2 py-1 text-white"
          >
            Use chat here
          </button>
        </div>
      )}

      <div
        ref={scrollRef}
        onScroll={(e) => {
          const element = e.currentTarget;
          stickToBottomRef.current =
            element.scrollHeight - element.scrollTop - element.clientHeight < 40;
        }}
        className="flex-1 overflow-y-auto px-3 py-3 space-y-3"
      >
        {view.items.length === 0 && !isRunning && (
          <div className="space-y-3 pt-6 text-center">
            <Bot size={28} className="mx-auto text-github-text-muted" />
            <p className="text-sm text-github-text-secondary">
              Claude Code runs in{' '}
              <code className="font-mono text-xs">
                {view.cwd ? relativePath(view.cwd) : 'this repo'}
              </code>{' '}
              and sees the diff on the left.
            </p>
            <div className="space-y-1.5 text-left">
              {STARTERS.map((starter) => (
                <button
                  key={starter}
                  type="button"
                  onClick={() => submit(starter)}
                  className="block w-full rounded border border-github-border px-3 py-2 text-left text-xs text-github-text-secondary hover:bg-github-bg-tertiary hover:text-github-text-primary"
                >
                  {starter}
                </button>
              ))}
            </div>
            <p className="text-[11px] text-github-text-muted">
              Tip: "Ask Claude" on any comment thread sends it to Claude here.
            </p>
          </div>
        )}
        {view.items.map((item) => (
          <ItemView
            key={item.id}
            item={item}
            agent={agent}
            {...(view.cwd ? { cwd: view.cwd } : {})}
            diffFiles={diffFiles}
            onOpenFile={onOpenFile}
            {...(syntaxTheme ? { syntaxTheme } : {})}
          />
        ))}
        {view.streaming && <Markdown text={view.streaming} syntaxTheme={syntaxTheme} />}
        {isRunning && !waiting && (
          <div className="flex items-center gap-1.5 text-xs text-github-text-muted">
            <Loader2 size={12} className="animate-spin" /> Working…
          </div>
        )}
      </div>

      <form
        className="border-t border-github-border p-2 space-y-1.5"
        onSubmit={(e) => {
          e.preventDefault();
          submit(draft);
        }}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('Files')) e.preventDefault();
        }}
        onDrop={(e) => {
          const files = Array.from(e.dataTransfer.files).filter(isChatImage);
          if (files.length > 0) {
            e.preventDefault();
            addImageFiles(files);
          }
        }}
      >
        {sendError && <div className="text-xs text-github-danger">{sendError}</div>}
        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {attachments.map((image) => (
              <span key={image.id} className="relative">
                <img
                  src={`data:${image.mediaType};base64,${image.data}`}
                  alt="Attached to the next message"
                  className="h-12 w-12 rounded border border-github-border object-cover"
                />
                <button
                  type="button"
                  onClick={() =>
                    setAttachments((current) => current.filter((item) => item.id !== image.id))
                  }
                  className="absolute -top-1.5 -right-1.5 rounded-full border border-github-border bg-github-bg-primary p-0.5 text-github-text-secondary hover:text-github-text-primary"
                  title="Remove image"
                >
                  <X size={10} />
                </button>
              </span>
            ))}
          </div>
        )}
        <textarea
          ref={inputRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onPaste={(e) => {
            const files = Array.from(e.clipboardData?.items ?? [])
              .filter((item) => item.kind === 'file')
              .map((item) => item.getAsFile())
              .filter((file): file is File => file !== null && isChatImage(file));
            if (files.length > 0) {
              e.preventDefault();
              addImageFiles(files);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit(draft);
            } else if (e.key === 'Escape' && isRunning) {
              e.preventDefault();
              void agent.interrupt();
            }
          }}
          rows={3}
          placeholder={
            isRunning
              ? 'Claude is working. Messages you send now are queued (Esc to stop)'
              : 'Ask Claude to change, explain or review… (Enter to send, Shift+Enter for a new line, / for commands)'
          }
          className="w-full resize-none rounded border border-github-border bg-github-bg-secondary px-2 py-1.5 text-sm text-github-text-primary placeholder:text-github-text-muted focus:border-github-info focus:outline-none"
        />
        <div className="flex items-center gap-1.5">
          <select
            value={view.mode}
            onChange={(e) => void agent.setMode(e.target.value as AgentPermissionMode)}
            className="min-w-0 rounded border border-github-border bg-github-bg-secondary px-1.5 py-1 text-xs text-github-text-secondary"
            title={MODES.find((mode) => mode.value === view.mode)?.hint}
          >
            {MODES.map((mode) => (
              <option key={mode.value} value={mode.value} title={mode.hint}>
                {mode.label}
              </option>
            ))}
          </select>
          <select
            value={selectedModel(models, view.model)}
            onChange={(e) => void agent.setModel(e.target.value)}
            className="min-w-0 rounded border border-github-border bg-github-bg-secondary px-1.5 py-1 text-xs text-github-text-secondary"
            title="Model"
          >
            {models.map((model) => (
              <option key={model.value} value={model.value} title={model.description}>
                {model.label}
              </option>
            ))}
          </select>
          <div className="ml-auto flex items-center gap-1.5">
            <input
              ref={fileInputRef}
              type="file"
              accept={AGENT_IMAGE_MEDIA_TYPES.join(',')}
              multiple
              hidden
              onChange={(e) => {
                if (e.target.files) addImageFiles(Array.from(e.target.files));
                e.target.value = '';
              }}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="rounded border border-github-border p-1.5 text-github-text-secondary hover:bg-github-bg-tertiary"
              title="Attach images: pick, paste, or drop them on the box"
            >
              <ImagePlus size={14} />
            </button>
            {isRunning && (
              <button
                type="button"
                onClick={() => void agent.interrupt()}
                className="rounded border border-github-border p-1.5 text-github-text-secondary hover:bg-github-bg-tertiary"
                title="Stop (Esc)"
              >
                <Square size={14} />
              </button>
            )}
            <button
              type="submit"
              disabled={(!draft.trim() && attachments.length === 0) || !agent.connected}
              className="rounded bg-github-accent p-1.5 text-white disabled:opacity-40"
              title="Send (Enter)"
            >
              <ArrowUp size={14} />
            </button>
          </div>
        </div>
      </form>
    </section>
  );
}
