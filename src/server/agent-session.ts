import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import { readdir, stat } from 'fs/promises';
import { homedir } from 'os';
import { basename, dirname, join } from 'path';
import { promisify } from 'util';

import {
  createSdkMcpServer,
  getSessionMessages,
  query,
  tool,
  type CanUseTool,
  type PermissionResult,
  type PermissionUpdate,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
  type SessionMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

import type {
  AgentEvent,
  AgentEventBody,
  AgentImageAttachment,
  AgentModel,
  AgentPermissionDecision,
  AgentPermissionMode,
  AgentQuestion,
  AgentState,
  LeanLevel,
} from '../types/agent.js';
import { AUTO_PERSONA, NO_PERSONA } from '../types/agent.js';
import type { CommentImport } from '../types/diff.js';

import { leanAppend } from './lean.js';
import { listPersonas, personaAppend, type Persona } from './personas.js';

const MAX_LOG_EVENTS = 5000;
const MAX_TOOL_RESULT_CHARS = 4000;
const MAX_HISTORY_MESSAGES = 400;
const DIFIT_COMMENT_TOOL = 'mcp__difit__add_diff_comment';

// With model "auto", a cheap Haiku call reads the first message of a fresh chat and picks the
// session's model: routine work runs on Sonnet, real problem solving on the default model.
// Once per session, not per message: a model switch mid-session re-reads the whole history uncached.
const AUTO_MODEL = 'auto';
const ROUTINE_MODEL = 'sonnet';
const ENGINEERING_MODEL = 'opus';
const CLASSIFY_TIMEOUT_MS = 20_000;

// The account's models, from the first query that reports them. Shared so a fresh chat's picker
// lists them before its own first message; until then the panel shows its built-in fallback.
let knownModels: AgentModel[] = [];
const CLASSIFY_PROMPT =
  'You route a coding chat to a model. Answer with exactly one word.' +
  ' Answer "routine" when the message asks for a small, well-understood change or a simple' +
  ' question: a typo, a rename, a one-line fix, a config bump, a commit message, formatting,' +
  ' a lookup. Answer "engineering" when it needs real problem solving: debugging, design,' +
  ' a feature across files, performance work, or anything ambiguous or risky.';

// With personas, the same call also names the persona that fits: "engineering kubernetes".
function classifyPrompt(personas: Persona[]): string {
  if (personas.length === 0) return CLASSIFY_PROMPT;
  return (
    CLASSIFY_PROMPT.replace('exactly one word', 'two words') +
    ' Then, as the second word, name the persona whose description fits the message best, or' +
    ` "${NO_PERSONA}" when none fits:\n` +
    personas.map((persona) => `- ${persona.name}: ${persona.description}`).join('\n')
  );
}

export interface FirstMessageRoute {
  route: 'routine' | 'engineering';
  persona: string;
}

export function parseRoute(answer: string, personas: Persona[]): FirstMessageRoute {
  const words = answer.toLowerCase().split(/[^a-z0-9_-]+/);
  const persona = personas.find((candidate) => words.includes(candidate.name.toLowerCase()));
  return {
    route: words.includes('routine') ? 'routine' : 'engineering',
    persona: persona?.name ?? NO_PERSONA,
  };
}

async function classifyFirstMessage(
  text: string,
  queryFn: typeof query,
  cwd: string,
  personas: Persona[],
): Promise<FirstMessageRoute> {
  const request = queryFn({
    prompt: text.slice(0, 2000),
    options: {
      cwd,
      model: 'haiku',
      maxTurns: 1,
      allowedTools: [],
      permissionMode: 'default',
      systemPrompt: classifyPrompt(personas),
    },
  });
  const timer = setTimeout(
    () => void request.interrupt().catch(() => undefined),
    CLASSIFY_TIMEOUT_MS,
  );
  try {
    let answer = '';
    for await (const message of request) {
      if (message.type === 'result') {
        answer = message.subtype === 'success' ? message.result : '';
      }
    }
    return parseRoute(answer, personas);
  } finally {
    clearTimeout(timer);
  }
}

interface EventSink {
  write(chunk: string): unknown;
}

interface PendingPermission {
  resolve: (result: PermissionResult) => void;
  input: Record<string, unknown>;
  suggestions?: PermissionUpdate[];
}

export interface AgentSessionOptions {
  cwd: string;
  addComments: (imports: CommentImport[]) => { count: number; warnings: string[] };
  model?: string;
  resume?: string;
  // Resume a copy of `resume` under a new ID, leaving the original (maybe open in a terminal) alone.
  fork?: boolean;
  permissionMode?: AgentPermissionMode;
  lean?: LeanLevel;
  // A persona name, NO_PERSONA (the default), or AUTO_PERSONA (picked with the model from the
  // first message).
  persona?: string;
  // Called when "auto" settles on a persona, so the hub can remember it for the worktree.
  onPersonaPicked?: (persona: string) => void;
  // Injected in tests.
  listPersonasFn?: () => Promise<Persona[]>;
  queryFn?: typeof query;
  getSessionMessagesFn?: typeof getSessionMessages;
}

const SYSTEM_PROMPT_APPEND = `
You are chatting with the user inside difit, a browser code-review tool. Your chat panel sits next to a
GitHub-style view of the repository's diff.
- The user watches the diff live. After you change files the diff refreshes by itself, so do not paste
  diffs or whole files back into chat.
- A message may start with <difit-context>, saying which revisions the diff pane shows, and may quote review
  comments the user left on specific lines of the diff.
- To point at specific lines, call mcp__difit__add_diff_comment: it puts an inline comment thread on that
  line in the diff the user is looking at. Prefer it to long line-by-line explanations in chat.
- The chat panel is narrow. Keep replies short and use path:line references.
- The difit hub keeps the user's todo list. When the user asks to add something to it, or you finish a turn
  leaving work that should not be forgotten and the user agrees to park it, use the hub-todo skill: it adds
  a todo through the hub API with source "ai" and a context note rich enough to pick the task up cold.`;

const execFileAsync = promisify(execFile);

// The notebook project the review-pr-notebook skill writes into (the hub's Notebooks tab).
function notebooksRoot(): string {
  return process.env.DIFIT_NOTEBOOKS ?? join(homedir(), 'pynbs');
}

async function repoName(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['remote', 'get-url', 'origin'], { cwd });
    const match = stdout.trim().match(/\/([^/]+?)(?:\.git)?\/?$/);
    if (match?.[1]) return match[1];
  } catch {
    // No remote; fall through to the main checkout's folder name.
  }
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { cwd },
    );
    return basename(dirname(stdout.trim()));
  } catch {
    return undefined;
  }
}

// A short system-prompt block: where this repo's hand-run notebooks live and which exist,
// so a new chat finds them (or updates the PR's notebook) instead of starting blind.
async function notebooksPrompt(cwd: string): Promise<string> {
  const name = await repoName(cwd);
  if (!name) return '';
  const root = join(notebooksRoot(), name);
  const found: { rel: string; mtime: number }[] = [];
  try {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      const files = entry.isDirectory()
        ? (await readdir(join(root, entry.name))).map((file) => join(entry.name, file))
        : [entry.name];
      for (const rel of files) {
        if (!rel.endsWith('.ipynb')) continue;
        found.push({ rel, mtime: (await stat(join(root, rel))).mtimeMs });
      }
    }
  } catch {
    // No notebooks folder for this repo yet.
  }
  const recent = found
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, 5)
    .map((file) => file.rel);
  return (
    `\n- Hand-run review/test notebooks for this repository live in ${root} (subfolders feat,` +
    ' fix, bug, chore; built with the review-pr-notebook skill). ' +
    (recent.length ? `Existing, newest first: ${recent.join(', ')}. ` : 'None exist yet. ') +
    'When the user asks about a notebook, or for one that is being prepared, look there first,' +
    " and update the PR's existing notebook rather than creating a second one." +
    '\n- The user may have this worktree open for review in difit next to this chat; the' +
    ' <difit-context> prefix on a message says what the diff pane currently shows.'
  );
}

// Async queue feeding user turns into a long-lived query() in streaming input mode.
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiters: ((result: IteratorResult<SDKUserMessage>) => void)[] = [];
  private closed = false;

  push(item: SDKUserMessage) {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
    } else {
      this.items.push(item);
    }
  }

  close() {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) {
          return Promise.resolve({ value: item, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

// Plain text the user typed in a transcript message, or undefined for tool results, slash
// command plumbing, system reminders and compaction summaries.
function transcriptUserText(message: unknown): string | undefined {
  const content = (message as { content?: unknown } | null)?.content;
  let text: string;
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .filter(
        (block: unknown): block is { type: 'text'; text: string } =>
          typeof block === 'object' &&
          block !== null &&
          (block as { type?: unknown }).type === 'text' &&
          typeof (block as { text?: unknown }).text === 'string',
      )
      .map((block) => block.text)
      .join('\n');
  } else {
    return undefined;
  }
  text = text.replace(/^<difit-context>[\s\S]*?<\/difit-context>\s*/, '').trim();
  if (
    !text ||
    /^<(command-|local-command|system-reminder|task-notification)/.test(text) ||
    text.startsWith('Caveat: ') ||
    text.startsWith('This session is being continued from a previous conversation')
  ) {
    return undefined;
  }
  return text;
}

function stringifyToolResult(content: unknown): string {
  let text: string;
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .map((block: unknown) => {
        if (typeof block === 'object' && block !== null && 'text' in block) {
          return String((block as { text: unknown }).text);
        }
        return '[non-text content]';
      })
      .join('\n');
  } else {
    text = JSON.stringify(content ?? '');
  }
  if (text.length > MAX_TOOL_RESULT_CHARS) {
    return `${text.slice(0, MAX_TOOL_RESULT_CHARS)}\n… (${text.length - MAX_TOOL_RESULT_CHARS} more characters)`;
  }
  return text;
}

function parseQuestions(input: Record<string, unknown>): AgentQuestion[] | undefined {
  const parsed = z
    .array(
      z.object({
        question: z.string(),
        header: z.string().optional(),
        multiSelect: z.boolean().optional(),
        options: z.array(z.object({ label: z.string(), description: z.string().optional() })),
      }),
    )
    .safeParse(input.questions);
  return parsed.success ? parsed.data : undefined;
}

/**
 * One Claude Code session owned by the difit server. The browser talks to it through
 * send/decide/interrupt and watches it through an SSE event log that replays on reconnect.
 */
export class AgentSession {
  private readonly options: AgentSessionOptions;
  private readonly clients = new Set<EventSink>();
  private readonly pending = new Map<string, PendingPermission>();
  private log: AgentEvent[] = [];
  private seq = 0;
  private queue: InputQueue | null = null;
  private activeQuery: Query | null = null;
  private state: AgentState = 'idle';
  private mode: AgentPermissionMode;
  private model: string | undefined;
  private lean: LeanLevel;
  // The level the running query's system prompt was built with.
  private appliedLean: LeanLevel;
  private persona: string;
  private appliedPersona: string;
  private personas: Persona[] = [];
  private readonly personasLoaded: Promise<void>;
  private tokens: number | undefined;
  private compacted = false;
  private notebooksAppend = '';
  private routing: Promise<FirstMessageRoute> | undefined;
  private sessionId: string | undefined;
  private forkPending: boolean;
  private replaying = false;
  private lastDiffContext: string | undefined;

  constructor(options: AgentSessionOptions) {
    this.options = options;
    this.mode = options.permissionMode ?? 'default';
    this.model = options.model;
    this.lean = options.lean ?? 'off';
    this.appliedLean = this.lean;
    this.persona = options.persona ?? NO_PERSONA;
    this.appliedPersona = this.persona;
    this.sessionId = options.resume;
    this.forkPending = Boolean(options.resume && options.fork);
    // A resumed session already has its model; "auto" only routes fresh chats.
    if (this.model === AUTO_MODEL && this.sessionId) this.model = undefined;
    if (this.persona === AUTO_PERSONA && this.sessionId) this.persona = NO_PERSONA;
    this.personasLoaded = (options.listPersonasFn ?? listPersonas)()
      .then((personas) => {
        this.personas = personas;
        this.emitStatus();
      })
      .catch(() => undefined);
    // Usually resolved long before the first message starts the query.
    void notebooksPrompt(options.cwd)
      .then((text) => {
        this.notebooksAppend = text;
      })
      .catch(() => undefined);
  }

  // Shows the tail of a resumed session's transcript, so a chat reopened after a restart (or
  // attached from the terminal) keeps its history on screen.
  async loadHistory() {
    if (!this.sessionId || this.log.length > 0) return;
    let messages: SessionMessage[];
    try {
      messages = await (this.options.getSessionMessagesFn ?? getSessionMessages)(this.sessionId);
    } catch {
      return;
    }
    this.replaying = true;
    try {
      for (const message of messages.slice(-MAX_HISTORY_MESSAGES)) {
        if (message.parent_tool_use_id) continue;
        if (message.type === 'user') {
          const text = transcriptUserText(message.message);
          if (text) this.emit({ type: 'user', text });
        }
        if (message.type === 'user' || message.type === 'assistant') {
          this.handleMessage(message as unknown as SDKMessage);
        }
      }
    } finally {
      this.replaying = false;
    }
  }

  addClient(sink: EventSink) {
    this.clients.add(sink);
    for (const event of this.log) {
      sink.write(`data: ${JSON.stringify(event)}\n\n`);
    }
    sink.write(`data: ${JSON.stringify(this.stamp(this.statusBody()))}\n\n`);
  }

  removeClient(sink: EventSink) {
    this.clients.delete(sink);
  }

  get isRunning(): boolean {
    return this.state === 'running';
  }

  send(text: string, diffContext?: string, images?: AgentImageAttachment[]) {
    const trimmed = text.trim();
    if (!trimmed && !images?.length) {
      throw new Error('Message is empty');
    }

    let content = trimmed;
    if (diffContext && diffContext !== this.lastDiffContext) {
      content = `<difit-context>The diff pane shows: ${diffContext}</difit-context>\n\n${trimmed}`;
      this.lastDiffContext = diffContext;
    }

    // The system prompt is fixed per query: a new lean level or persona restarts it (same session)
    // between turns.
    const promptChanged = this.appliedLean !== this.lean || this.appliedPersona !== this.persona;
    if (this.queue && this.state === 'idle' && promptChanged) this.stop();

    this.emit({ type: 'user', text: trimmed, ...(images?.length ? { images } : {}) });
    this.setState('running');
    const message = {
      type: 'user',
      message: {
        role: 'user',
        content: images?.length
          ? [
              ...images.map((image) => ({
                type: 'image' as const,
                source: {
                  type: 'base64' as const,
                  media_type: image.mediaType,
                  data: image.data,
                },
              })),
              ...(content ? [{ type: 'text' as const, text: content }] : []),
            ]
          : content,
      },
      parent_tool_use_id: null,
    } as SDKUserMessage;

    const routes = this.model === AUTO_MODEL || this.persona === AUTO_PERSONA;
    if (routes && !this.queue && !this.sessionId) {
      // Route the fresh chat by its first message; messages sent meanwhile queue behind it.
      this.routing ??= this.route(trimmed);
      void this.routing.then(({ route, persona }) => {
        if (this.model === AUTO_MODEL) {
          this.model = route === 'routine' ? ROUTINE_MODEL : ENGINEERING_MODEL;
        }
        if (this.persona === AUTO_PERSONA) {
          this.persona = persona;
          this.options.onPersonaPicked?.(persona);
        }
        this.emitStatus();
        this.startAndPush(message);
      });
      return;
    }
    if (this.model === AUTO_MODEL) this.model = undefined;
    if (this.persona === AUTO_PERSONA) this.persona = NO_PERSONA;
    this.startAndPush(message);
  }

  private startAndPush(message: SDKUserMessage) {
    if (!this.queue) {
      this.start();
    }
    this.queue?.push(message);
  }

  private async route(text: string): Promise<FirstMessageRoute> {
    await this.personasLoaded;
    const personas = this.persona === AUTO_PERSONA ? this.personas : [];
    // Nothing to decide: a set model and no personas to choose from.
    if (this.model !== AUTO_MODEL && personas.length === 0) {
      return { route: 'engineering', persona: NO_PERSONA };
    }
    try {
      return await classifyFirstMessage(
        text,
        this.options.queryFn ?? query,
        this.options.cwd,
        personas,
      );
    } catch {
      return { route: 'engineering', persona: NO_PERSONA };
    }
  }

  decide(decision: AgentPermissionDecision) {
    const pending = this.pending.get(decision.requestId);
    if (!pending) {
      throw new Error(`No pending permission request: ${decision.requestId}`);
    }
    this.pending.delete(decision.requestId);

    let result: PermissionResult;
    switch (decision.decision) {
      case 'allow':
        result = { behavior: 'allow', updatedInput: pending.input };
        break;
      case 'always':
        result = {
          behavior: 'allow',
          updatedInput: pending.input,
          ...(pending.suggestions ? { updatedPermissions: pending.suggestions } : {}),
        };
        break;
      case 'answer':
        result = {
          behavior: 'allow',
          updatedInput: { ...pending.input, answers: decision.answers },
        };
        break;
      case 'deny':
        result = {
          behavior: 'deny',
          message: decision.message?.trim() || 'The user denied this action in difit.',
        };
        break;
    }

    pending.resolve(result);
    this.emit({
      type: 'permission_resolved',
      requestId: decision.requestId,
      allowed: result.behavior === 'allow',
    });
  }

  async setMode(mode: AgentPermissionMode) {
    const previous = this.mode;
    this.mode = mode;
    try {
      await this.activeQuery?.setPermissionMode(mode);
    } catch (error) {
      // e.g. auto mode is not available for this account: stay in the old mode and say why.
      this.mode = previous;
      const reason = error instanceof Error ? error.message : String(error);
      this.emit({ type: 'error', message: `Could not switch to ${mode} mode: ${reason}` });
      throw error;
    } finally {
      this.emitStatus();
    }
  }

  async setModel(model: string | undefined) {
    this.model = model;
    await this.activeQuery?.setModel(model);
    this.emitStatus();
  }

  setLean(lean: LeanLevel) {
    this.lean = lean;
    this.emitStatus();
  }

  async setPersona(persona: string) {
    await this.personasLoaded;
    const known =
      persona === AUTO_PERSONA ||
      persona === NO_PERSONA ||
      this.personas.some((candidate) => candidate.name === persona);
    if (!known) throw new Error(`Unknown persona: ${persona}`);
    this.persona = persona;
    this.emitStatus();
  }

  async interrupt() {
    this.denyAllPending('Interrupted by the user.');
    await this.activeQuery?.interrupt();
  }

  // Asks Claude Code to summarize the conversation in place, freeing context.
  compact() {
    this.send('/compact');
  }

  // Ends the current conversation; the next message starts a fresh Claude session.
  reset() {
    this.stop();
    this.sessionId = undefined;
    this.lastDiffContext = undefined;
    this.log = [];
    this.emit({ type: 'reset' });
    this.setState('idle');
  }

  stop() {
    this.denyAllPending('The session was closed.');
    this.queue?.close();
    this.queue = null;
    this.activeQuery?.close();
    this.activeQuery = null;
  }

  private start() {
    const queue = new InputQueue();
    this.queue = queue;

    const difitServer = createSdkMcpServer({
      name: 'difit',
      tools: [
        tool(
          'add_diff_comment',
          'Add an inline review comment to a line (or line range) of the diff the user is viewing in difit.',
          {
            filePath: z
              .string()
              .describe('Path relative to the repository root, as shown in the diff'),
            line: z
              .number()
              .int()
              .positive()
              .describe('Line number in the chosen side of the diff'),
            endLine: z.number().int().positive().optional().describe('Last line, for a range'),
            side: z
              .enum(['old', 'new'])
              .optional()
              .describe('"new" (default) for added/context lines, "old" for removed lines'),
            body: z.string().describe('Comment text (Markdown)'),
          },
          ({ filePath, line, endLine, side, body }) => {
            const { count, warnings } = this.options.addComments([
              {
                type: 'thread',
                filePath,
                position: {
                  side: side ?? 'new',
                  line: endLine && endLine > line ? { start: line, end: endLine } : line,
                },
                body,
                author: 'Claude',
              },
            ]);
            const note = warnings.length > 0 ? ` Warnings: ${warnings.join('; ')}` : '';
            return Promise.resolve({
              content: [{ type: 'text' as const, text: `Added ${count} comment(s).${note}` }],
            });
          },
          // Load up front so Claude does not have to search for it first.
          { alwaysLoad: true },
        ),
      ],
    });

    this.appliedLean = this.lean;
    this.appliedPersona = this.persona;
    const persona = this.personas.find((candidate) => candidate.name === this.persona);
    const queryFn = this.options.queryFn ?? query;
    const activeQuery = queryFn({
      prompt: queue,
      options: {
        cwd: this.options.cwd,
        ...(this.model ? { model: this.model } : {}),
        ...(this.sessionId ? { resume: this.sessionId } : {}),
        ...(this.forkPending ? { forkSession: true } : {}),
        permissionMode: this.mode,
        allowDangerouslySkipPermissions: true,
        includePartialMessages: true,
        settingSources: ['user', 'project', 'local'],
        systemPrompt: {
          type: 'preset',
          preset: 'claude_code',
          append:
            SYSTEM_PROMPT_APPEND +
            this.notebooksAppend +
            leanAppend(this.lean) +
            personaAppend(persona),
        },
        mcpServers: { difit: difitServer },
        canUseTool: this.canUseTool,
        ...(process.env.DIFIT_CLAUDE_EXECUTABLE
          ? { pathToClaudeCodeExecutable: process.env.DIFIT_CLAUDE_EXECUTABLE }
          : {}),
      },
    });
    this.activeQuery = activeQuery;
    void this.consume(activeQuery, queue);
    void this.loadModels(activeQuery);
  }

  private async loadModels(activeQuery: Query) {
    try {
      const models = await activeQuery.supportedModels();
      knownModels = models.map(({ value, displayName, description, resolvedModel }) => ({
        value,
        label: displayName,
        description,
        ...(resolvedModel ? { resolvedModel } : {}),
      }));
      this.emitStatus();
    } catch {
      // Keep the panel's fallback list.
    }
  }

  private async consume(activeQuery: Query, queue: InputQueue) {
    try {
      for await (const message of activeQuery) {
        this.handleMessage(message);
      }
    } catch (error) {
      if (this.queue === queue) {
        this.emit({
          type: 'error',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      // A reset may already have replaced this query with a new one.
      if (this.queue === queue) {
        this.queue = null;
        this.activeQuery = null;
        this.denyAllPending('The Claude session ended.');
        this.setState('idle');
      }
    }
  }

  private handleMessage(message: SDKMessage) {
    switch (message.type) {
      case 'system':
        if (message.subtype === 'init') {
          this.sessionId = message.session_id;
          this.forkPending = false;
          this.model = message.model;
          this.emitStatus();
        }
        if ((message as { subtype?: string }).subtype === 'compact_boundary') {
          // Unknown until the next turn reports what the summarized history costs.
          this.tokens = undefined;
          this.compacted = true;
          this.emitStatus();
        }
        return;

      case 'stream_event':
        if (
          message.parent_tool_use_id === null &&
          message.event.type === 'content_block_delta' &&
          message.event.delta.type === 'text_delta'
        ) {
          this.setState('running');
          this.emit({ type: 'text_delta', delta: message.event.delta.text });
        }
        return;

      case 'assistant': {
        this.setState('running');
        const parentId = message.parent_tool_use_id ?? undefined;
        // What the main conversation occupies right now: everything the last call read + wrote.
        const usage = message.message.usage;
        if (usage && !parentId) {
          this.tokens =
            (usage.input_tokens ?? 0) +
            (usage.cache_read_input_tokens ?? 0) +
            (usage.cache_creation_input_tokens ?? 0) +
            (usage.output_tokens ?? 0);
          this.compacted = false;
        }
        for (const block of message.message.content) {
          if (block.type === 'text' && block.text.trim()) {
            this.emit({ type: 'text', text: block.text, ...(parentId ? { parentId } : {}) });
          } else if (block.type === 'thinking' && block.thinking.trim() && !parentId) {
            this.emit({ type: 'thinking', text: block.thinking });
          } else if (block.type === 'tool_use') {
            this.emit({
              type: 'tool_use',
              toolUseId: block.id,
              name: block.name,
              input: (block.input ?? {}) as Record<string, unknown>,
              ...(parentId ? { parentId } : {}),
            });
          }
        }
        if (message.error) {
          this.emit({ type: 'error', message: `Claude API error: ${message.error}` });
        }
        return;
      }

      case 'user': {
        const content = message.message.content;
        if (!Array.isArray(content)) {
          return;
        }
        for (const block of content) {
          if (block.type === 'tool_result') {
            this.emit({
              type: 'tool_result',
              toolUseId: block.tool_use_id,
              isError: block.is_error === true,
              content: stringifyToolResult(block.content),
            });
          }
        }
        return;
      }

      case 'result':
        this.emit({
          type: 'result',
          ok: message.subtype === 'success' && !message.is_error,
          durationMs: message.duration_ms,
          costUsd: message.total_cost_usd,
          numTurns: message.num_turns,
          ...(message.subtype !== 'success' && message.errors.length > 0
            ? { error: message.errors.join('\n') }
            : {}),
        });
        this.setState('idle');
        return;

      default:
        return;
    }
  }

  private canUseTool: CanUseTool = (toolName, input, { signal, suggestions, decisionReason }) => {
    // Our own tool only annotates the diff in this tab, so it never needs a prompt.
    if (toolName === DIFIT_COMMENT_TOOL) {
      return Promise.resolve({ behavior: 'allow', updatedInput: input });
    }
    const requestId = randomUUID();
    const questions = toolName === 'AskUserQuestion' ? parseQuestions(input) : undefined;

    return new Promise<PermissionResult>((resolve) => {
      this.pending.set(requestId, {
        resolve,
        input,
        ...(suggestions ? { suggestions } : {}),
      });
      this.emit({
        type: 'permission',
        requestId,
        toolName,
        input,
        canAlwaysAllow: (suggestions?.length ?? 0) > 0,
        ...(decisionReason ? { reason: decisionReason } : {}),
        ...(questions ? { questions } : {}),
      });
      signal.addEventListener('abort', () => {
        if (this.pending.delete(requestId)) {
          resolve({ behavior: 'deny', message: 'Aborted.' });
          this.emit({ type: 'permission_resolved', requestId, allowed: false });
        }
      });
    });
  };

  private denyAllPending(message: string) {
    for (const [requestId, pending] of this.pending) {
      pending.resolve({ behavior: 'deny', message, interrupt: true });
      this.emit({ type: 'permission_resolved', requestId, allowed: false });
    }
    this.pending.clear();
  }

  private setState(state: AgentState) {
    if (!this.replaying && this.state !== state) {
      this.state = state;
      this.emitStatus();
    }
  }

  private emitStatus() {
    this.broadcast(this.stamp(this.statusBody()));
  }

  private statusBody(): AgentEventBody {
    return {
      type: 'status',
      state: this.state,
      mode: this.mode,
      lean: this.lean,
      persona: this.persona,
      personas: this.personas.map(({ name, description }) => ({ name, description })),
      models: knownModels,
      cwd: this.options.cwd,
      ...(this.model ? { model: this.model } : {}),
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      ...(this.tokens !== undefined ? { tokens: this.tokens } : {}),
      ...(this.compacted ? { compacted: true } : {}),
    };
  }

  private stamp(body: AgentEventBody): AgentEvent {
    this.seq += 1;
    return { ...body, seq: this.seq, at: new Date().toISOString() };
  }

  private emit(body: AgentEventBody) {
    const event = this.stamp(body);
    // Deltas are superseded by the final text event, so replays skip them.
    if (body.type !== 'text_delta') {
      this.log.push(event);
      if (this.log.length > MAX_LOG_EVENTS) {
        this.log.splice(0, this.log.length - MAX_LOG_EVENTS);
      }
    }
    this.broadcast(event);
  }

  private broadcast(event: AgentEvent) {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of this.clients) {
      client.write(payload);
    }
  }
}
