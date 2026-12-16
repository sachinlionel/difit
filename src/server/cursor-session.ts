import { spawn, type ChildProcess } from 'child_process';

import type {
  AgentEvent,
  AgentEventBody,
  AgentImageAttachment,
  AgentModel,
  AgentPermissionDecision,
  AgentPermissionMode,
  AgentState,
  LeanLevel,
} from '../types/agent.js';
import { AUTO_PERSONA, NO_PERSONA } from '../types/agent.js';

import { leanAppend } from './lean.js';
import { listPersonas, personaAppend, type Persona } from './personas.js';

// The chat engine for `difit hub --grok`: each turn runs Cursor's CLI (cursor-agent) with a Grok
// model and maps its stream-json output onto the same events the Claude session emits, so the
// chat panel works unchanged. Billed to the Cursor plan cursor-agent is logged in to.
const CURSOR_DEFAULT_MODEL = 'cursor-grok-4.6-high';
const CURSOR_MODELS: AgentModel[] = ['low', 'medium', 'high', 'xhigh'].map((tier) => ({
  value: `cursor-grok-4.6-${tier}`,
  label: `Grok 4.6 ${tier}`,
}));
const MAX_LOG_EVENTS = 5000;
const MAX_TOOL_RESULT_CHARS = 4000;

const PREAMBLE = `You are chatting with the user inside difit, a browser code-review tool, next to a live view of
this repository's diff. After you change files the diff refreshes by itself, so do not paste diffs or
whole files back. A message may start with <difit-context>, saying which revisions the diff shows. The
chat panel is narrow: keep replies short.`;

interface EventSink {
  write(chunk: string): unknown;
}

export interface CursorSessionOptions {
  cwd: string;
  model?: string;
  resume?: string;
  permissionMode?: AgentPermissionMode;
  lean?: LeanLevel;
  persona?: string;
  // Injected in tests.
  spawnFn?: typeof spawn;
  listPersonasFn?: () => Promise<Persona[]>;
}

// "readToolCall" -> "Read", so tool rows read like the Claude session's.
function toolName(key: string): string {
  const base = key.replace(/ToolCall$/, '');
  return base.charAt(0).toUpperCase() + base.slice(1);
}

// One line of cursor-agent's stream-json output -> chat events, plus the chat id it reports.
export function mapCursorLine(line: string): { events: AgentEventBody[]; sessionId?: string } {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return { events: [] };
  }
  const sessionId = typeof data.session_id === 'string' ? data.session_id : undefined;
  const withId = (events: AgentEventBody[]) => ({ events, ...(sessionId ? { sessionId } : {}) });
  switch (data.type) {
    case 'assistant': {
      const message = data.message as { content?: { type?: string; text?: string }[] } | undefined;
      const text = (message?.content ?? [])
        .filter((part) => part.type === 'text' && part.text)
        .map((part) => part.text)
        .join('');
      return withId(text ? [{ type: 'text', text }] : []);
    }
    case 'tool_call': {
      const callId = typeof data.call_id === 'string' ? data.call_id : '';
      const call = (data.tool_call ?? {}) as Record<
        string,
        { args?: Record<string, unknown>; result?: Record<string, unknown> }
      >;
      const [key, value] = Object.entries(call)[0] ?? [];
      if (!key || !value) return withId([]);
      if (data.subtype === 'started') {
        return withId([
          { type: 'tool_use', toolUseId: callId, name: toolName(key), input: value.args ?? {} },
        ]);
      }
      const result = value.result ?? {};
      const isError = !('success' in result);
      const content =
        'rejected' in result
          ? "Rejected: not on Cursor's command allowlist. Switch the chat to Auto to allow commands."
          : JSON.stringify(result.success ?? result.error ?? result, null, 1);
      return withId([
        {
          type: 'tool_result',
          toolUseId: callId,
          isError,
          content: content.slice(0, MAX_TOOL_RESULT_CHARS),
        },
      ]);
    }
    case 'result': {
      const ok = data.subtype === 'success' && data.is_error !== true;
      return withId([
        {
          type: 'result',
          ok,
          durationMs: typeof data.duration_ms === 'number' ? data.duration_ms : 0,
          numTurns: 1,
          ...(ok ? {} : { error: typeof data.result === 'string' ? data.result : 'Failed' }),
        },
      ]);
    }
    default:
      return withId([]);
  }
}

export class CursorAgentSession {
  private readonly options: CursorSessionOptions;
  private readonly clients = new Set<EventSink>();
  private log: AgentEvent[] = [];
  private seq = 0;
  private state: AgentState = 'idle';
  private mode: AgentPermissionMode;
  private model: string;
  private lean: LeanLevel;
  private persona: string;
  private personas: Persona[] = [];
  private sessionId: string | undefined;
  // The settings the chat was last told about; a change is repeated in the next prompt.
  private briefed: string | undefined;
  private child: ChildProcess | undefined;
  private readonly queue: string[] = [];
  private lastDiffContext: string | undefined;

  constructor(options: CursorSessionOptions) {
    this.options = options;
    this.mode = options.permissionMode ?? 'default';
    this.model = options.model?.startsWith('cursor-') ? options.model : CURSOR_DEFAULT_MODEL;
    this.lean = options.lean ?? 'off';
    // No model call to pick a persona from the first message here: "auto" means none.
    this.persona =
      options.persona && options.persona !== AUTO_PERSONA ? options.persona : NO_PERSONA;
    this.sessionId = options.resume;
    void (options.listPersonasFn ?? listPersonas)()
      .then((personas) => {
        this.personas = personas;
        this.emitStatus();
      })
      .catch(() => undefined);
  }

  // cursor-agent keeps its transcripts to itself; a reopened chat starts with an empty panel.
  async loadHistory() {}

  addClient(sink: EventSink) {
    this.clients.add(sink);
    for (const event of this.log) sink.write(`data: ${JSON.stringify(event)}\n\n`);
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
    if (!trimmed) throw new Error('Message is empty');
    if (images?.length) throw new Error('Images are not supported with Grok');
    let content = trimmed;
    if (diffContext && diffContext !== this.lastDiffContext) {
      content = `<difit-context>The diff pane shows: ${diffContext}</difit-context>\n\n${trimmed}`;
      this.lastDiffContext = diffContext;
    }
    this.emit({ type: 'user', text: trimmed });
    this.queue.push(content);
    if (!this.child) this.runNext();
  }

  private brief(): string {
    const persona = this.personas.find((candidate) => candidate.name === this.persona);
    const settings = `${this.lean}|${this.persona}|${this.mode}`;
    if (this.briefed === settings) return '';
    this.briefed = settings;
    const plan =
      this.mode === 'plan'
        ? '\nPlan only: do not edit files or run commands that change state.'
        : '';
    return `<instructions>\n${PREAMBLE}${leanAppend(this.lean)}${personaAppend(persona)}${plan}\n</instructions>\n\n`;
  }

  private runNext() {
    const content = this.queue.shift();
    if (content === undefined) {
      this.setState('idle');
      return;
    }
    this.setState('running');
    // No prompts to answer here: plan is read-only, default runs only commands on Cursor's own
    // allowlist (~/.cursor/cli-config.json), the other modes run everything.
    const force = this.mode !== 'default' && this.mode !== 'plan';
    const args = [
      '-p',
      '--output-format',
      'stream-json',
      '--model',
      this.model,
      // The worktree is the user's own checkout; trusting it does not approve any command.
      '--trust',
      ...(this.mode === 'plan' ? ['--mode', 'plan'] : []),
      ...(this.sessionId ? ['--resume', this.sessionId] : []),
      ...(force ? ['--force'] : []),
      this.brief() + content,
    ];
    // stdin closed: cursor-agent waits on an open pipe.
    const child = (this.options.spawnFn ?? spawn)('cursor-agent', args, {
      cwd: this.options.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    let buffer = '';
    let stderr = '';
    let sawResult = false;
    child.stdout?.on('data', (data: Buffer) => {
      buffer += data.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const { events, sessionId } = mapCursorLine(line);
        if (sessionId && sessionId !== this.sessionId) {
          this.sessionId = sessionId;
          this.emitStatus();
        }
        for (const event of events) {
          if (event.type === 'result') sawResult = true;
          this.emit(event);
        }
      }
    });
    child.stderr?.on('data', (data: Buffer) => {
      stderr = (stderr + data.toString()).slice(-2000);
    });
    child.on('error', (error) => {
      this.emit({ type: 'error', message: `cursor-agent did not start: ${error.message}` });
    });
    child.on('close', (code, signal) => {
      if (this.child === child) this.child = undefined;
      if (!sawResult) {
        this.emit({
          type: 'error',
          message: signal
            ? 'Stopped.'
            : `cursor-agent exited (${code ?? 'killed'}): ${stderr.trim().slice(-600) || 'no output'}`,
        });
      }
      this.runNext();
    });
  }

  decide(_decision: AgentPermissionDecision) {
    throw new Error('Grok chats do not ask for permissions');
  }

  setMode(mode: AgentPermissionMode): Promise<void> {
    this.mode = mode;
    this.emitStatus();
    return Promise.resolve();
  }

  setModel(model: string | undefined): Promise<void> {
    this.model = model?.startsWith('cursor-') ? model : CURSOR_DEFAULT_MODEL;
    this.emitStatus();
    return Promise.resolve();
  }

  setLean(lean: LeanLevel) {
    this.lean = lean;
    this.emitStatus();
  }

  setPersona(persona: string): Promise<void> {
    const known =
      persona === NO_PERSONA ||
      persona === AUTO_PERSONA ||
      this.personas.some((candidate) => candidate.name === persona);
    if (!known) throw new Error(`Unknown persona: ${persona}`);
    this.persona = persona === AUTO_PERSONA ? NO_PERSONA : persona;
    this.emitStatus();
    return Promise.resolve();
  }

  interrupt(): Promise<void> {
    this.queue.length = 0;
    this.child?.kill('SIGTERM');
    return Promise.resolve();
  }

  compact() {
    this.emit({ type: 'error', message: 'Compacting is not available with Grok.' });
  }

  reset() {
    this.stop();
    this.sessionId = undefined;
    this.briefed = undefined;
    this.lastDiffContext = undefined;
    this.log = [];
    this.emit({ type: 'reset' });
    this.emitStatus();
  }

  stop() {
    this.queue.length = 0;
    this.child?.kill('SIGTERM');
    this.child = undefined;
    this.setState('idle');
  }

  private setState(state: AgentState) {
    if (this.state === state) return;
    this.state = state;
    this.emitStatus();
  }

  private statusBody(): AgentEventBody {
    return {
      type: 'status',
      state: this.state,
      mode: this.mode,
      lean: this.lean,
      persona: this.persona,
      personas: this.personas.map(({ name, description }) => ({ name, description })),
      models: CURSOR_MODELS,
      model: this.model,
      cwd: this.options.cwd,
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
    };
  }

  private emitStatus() {
    this.broadcast(this.stamp(this.statusBody()));
  }

  private stamp(body: AgentEventBody): AgentEvent {
    this.seq += 1;
    return { ...body, seq: this.seq, at: new Date().toISOString() };
  }

  private emit(body: AgentEventBody) {
    const event = this.stamp(body);
    this.log.push(event);
    if (this.log.length > MAX_LOG_EVENTS) this.log = this.log.slice(-MAX_LOG_EVENTS);
    this.broadcast(event);
  }

  private broadcast(event: AgentEvent) {
    for (const client of this.clients) client.write(`data: ${JSON.stringify(event)}\n\n`);
  }
}
