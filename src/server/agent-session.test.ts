import type {
  ModelInfo,
  Options,
  Query,
  SDKMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it, vi } from 'vitest';

import type { AgentEvent } from '../types/agent.js';

import { AgentSession } from './agent-session.js';

type QueryParams = { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options };

// A fake query(): for each user turn it runs `script`, which can emit SDK messages and ask permissions.
function createFakeQuery(
  script: (
    turn: SDKUserMessage,
    emit: (message: SDKMessage) => void,
    options: Options,
  ) => Promise<void>,
  // What supportedModels() returns; without it the method is missing, like an SDK that lacks it.
  models?: ModelInfo[],
) {
  const calls: QueryParams[] = [];
  const queryFn = vi.fn((params: QueryParams) => {
    calls.push(params);
    const outbox: SDKMessage[] = [];
    const waker: { wake: (() => void) | null } = { wake: null };
    let done = false;
    const emit = (message: SDKMessage) => {
      outbox.push(message);
      waker.wake?.();
    };

    void (async () => {
      // A string prompt (the model classifier) is one turn; chats stream turns.
      const turns: Iterable<SDKUserMessage> | AsyncIterable<SDKUserMessage> =
        typeof params.prompt === 'string'
          ? [
              {
                type: 'user',
                message: { role: 'user', content: params.prompt },
                parent_tool_use_id: null,
              } as SDKUserMessage,
            ]
          : params.prompt;
      for await (const turn of turns) {
        await script(turn, emit, params.options ?? {});
      }
      done = true;
      waker.wake?.();
    })();

    async function* messages() {
      while (true) {
        const next = outbox.shift();
        if (next) {
          yield next;
        } else if (done) {
          return;
        } else {
          await new Promise<void>((resolve) => (waker.wake = resolve));
        }
      }
    }

    const iterator = messages();
    return Object.assign(iterator, {
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
      setModel: vi.fn(),
      close: vi.fn(),
      ...(models ? { supportedModels: vi.fn(() => Promise.resolve(models)) } : {}),
    }) as unknown as Query;
  });
  return { queryFn, calls };
}

function collect(session: AgentSession) {
  const events: AgentEvent[] = [];
  session.addClient({
    write: (chunk: string) => {
      events.push(JSON.parse(chunk.replace(/^data: /, '')) as AgentEvent);
    },
  });
  return events;
}

const permissionOptions = (extra: Record<string, unknown> = {}) => ({
  signal: new AbortController().signal,
  toolUseID: 'toolu_test',
  requestId: 'req_test',
  ...extra,
});

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('Timed out');
}

const result = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  duration_ms: 1200,
  total_cost_usd: 0.01,
  num_turns: 1,
} as unknown as SDKMessage;

describe('AgentSession', () => {
  describe('models', () => {
    const start = (models?: ModelInfo[]) => {
      const { queryFn } = createFakeQuery(async (_turn, emit) => {
        emit(result);
        await Promise.resolve();
      }, models);
      const session = new AgentSession({
        cwd: '/repo',
        addComments: () => ({ count: 0, warnings: [] }),
        queryFn,
      });
      const events = collect(session);
      session.send('hi');
      return { session, events };
    };

    it('keeps working without an error when the model list is unavailable', async () => {
      const { session, events } = start();
      await waitFor(() => events.some((event) => event.type === 'result'));
      expect(events.some((event) => event.type === 'error')).toBe(false);
      session.stop();
    });

    it("reports the account's models in the status, for this and later chats", async () => {
      const { session, events } = start([
        {
          value: 'fable',
          resolvedModel: 'claude-fable-5-1',
          displayName: 'Fable',
          description: 'Most capable',
        } as ModelInfo,
      ]);
      const expected = [
        {
          value: 'fable',
          label: 'Fable',
          description: 'Most capable',
          resolvedModel: 'claude-fable-5-1',
        },
      ];
      await waitFor(() =>
        events.some((event) => event.type === 'status' && event.models.length > 0),
      );
      const status = events.filter((event) => event.type === 'status').at(-1);
      expect(status?.type === 'status' && status.models).toEqual(expected);
      session.stop();

      const later = collect(
        new AgentSession({ cwd: '/repo', addComments: () => ({ count: 0, warnings: [] }) }),
      );
      expect(later[0]?.type === 'status' && later[0].models).toEqual(expected);
    });
  });

  describe('lean mode', () => {
    const appendOf = (call: QueryParams | undefined) =>
      (call?.options?.systemPrompt as { append?: string } | undefined)?.append ?? '';

    const idle = (events: AgentEvent[], count: number) =>
      events.filter((event) => event.type === 'result').length >= count;

    it('adds the ladder to the system prompt only when a level is set', async () => {
      const prompts: string[] = [];
      for (const lean of [undefined, 'lite', 'full'] as const) {
        const { queryFn, calls } = createFakeQuery(async (_turn, emit) => {
          emit(result);
          await Promise.resolve();
        });
        const session = new AgentSession({
          cwd: '/repo',
          addComments: () => ({ count: 0, warnings: [] }),
          queryFn,
          ...(lean ? { lean } : {}),
        });
        const events = collect(session);
        session.send('hi');
        await waitFor(() => idle(events, 1));
        prompts.push(appendOf(calls[0]));
        session.stop();
      }
      expect(prompts[0]).not.toContain('Lean mode');
      expect(prompts[1]).toContain('Lean mode');
      expect(prompts[1]).not.toContain('Prefer deleting code');
      expect(prompts[2]).toContain('Prefer deleting code');
    });

    it('applies a changed level from the next message and reports it', async () => {
      const { queryFn, calls } = createFakeQuery(async (_turn, emit) => {
        emit(result);
        await Promise.resolve();
      });
      const session = new AgentSession({
        cwd: '/repo',
        addComments: () => ({ count: 0, warnings: [] }),
        queryFn,
      });
      const events = collect(session);
      session.send('one');
      await waitFor(() => idle(events, 1));

      session.setLean('full');
      expect(events.at(-1)).toMatchObject({ type: 'status', lean: 'full' });
      session.send('two');
      await waitFor(() => idle(events, 2));

      expect(appendOf(calls[0])).not.toContain('Lean mode');
      expect(appendOf(calls[1])).toContain('Prefer deleting code');
      session.stop();
    });
  });

  it('streams assistant text and tool calls and returns to idle', async () => {
    const { queryFn, calls } = createFakeQuery(async (_turn, emit) => {
      emit({
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          content: [
            { type: 'text', text: 'Looking.' },
            { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/repo/a.ts' } },
          ],
        },
      } as unknown as SDKMessage);
      emit({
        type: 'user',
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file body' }],
        },
      } as unknown as SDKMessage);
      emit(result);
      await Promise.resolve();
    });
    const session = new AgentSession({
      cwd: '/repo',
      addComments: () => ({ count: 0, warnings: [] }),
      queryFn,
    });
    const events = collect(session);

    session.send('What does a.ts do?', 'working compared with HEAD');
    await waitFor(() => events.some((event) => event.type === 'result'));

    expect(calls[0]!.options?.cwd).toBe('/repo');
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining(['user', 'text', 'tool_use', 'tool_result', 'result']),
    );
    expect(events.at(-1)).toMatchObject({ type: 'status', state: 'idle' });
    expect(session.isRunning).toBe(false);
  });

  it('prefixes the diff context only when it changes', async () => {
    const turns: string[] = [];
    const { queryFn } = createFakeQuery(async (turn, emit) => {
      turns.push(String(turn.message.content));
      emit(result);
      await Promise.resolve();
    });
    const session = new AgentSession({
      cwd: '/repo',
      addComments: () => ({ count: 0, warnings: [] }),
      queryFn,
    });

    session.send('one', 'working compared with HEAD');
    session.send('two', 'working compared with HEAD');
    session.send('three', 'staged compared with HEAD');
    await waitFor(() => turns.length === 3);

    expect(turns[0]).toContain('<difit-context>The diff pane shows: working compared with HEAD');
    expect(turns[1]).toBe('two');
    expect(turns[2]).toContain('staged compared with HEAD');
  });

  it('sends attached images as image blocks and echoes them to the browser', async () => {
    const contents: unknown[] = [];
    const { queryFn } = createFakeQuery(async (turn, emit) => {
      contents.push(turn.message.content);
      emit(result);
      await Promise.resolve();
    });
    const session = new AgentSession({
      cwd: '/repo',
      addComments: () => ({ count: 0, warnings: [] }),
      queryFn,
    });
    const events = collect(session);
    const image = { mediaType: 'image/png' as const, data: 'aGVsbG8=' };

    session.send('what is this?', undefined, [image]);
    // An image alone, with no text, is a valid message too.
    session.send('', undefined, [image]);
    await waitFor(() => contents.length === 2);

    expect(contents[0]).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
      { type: 'text', text: 'what is this?' },
    ]);
    expect(contents[1]).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
    ]);
    const userEvents = events.filter((event) => event.type === 'user');
    expect(userEvents[0]).toMatchObject({ text: 'what is this?', images: [image] });
    expect(() => session.send('', undefined, [])).toThrow('Message is empty');
  });

  it('routes permission prompts and answers through the browser', async () => {
    let decision: unknown;
    const { queryFn } = createFakeQuery(async (_turn, emit, options) => {
      decision = await options.canUseTool!(
        'Bash',
        { command: 'pnpm test' },
        permissionOptions({ suggestions: [] }),
      );
      emit(result);
    });
    const session = new AgentSession({
      cwd: '/repo',
      addComments: () => ({ count: 0, warnings: [] }),
      queryFn,
    });
    const events = collect(session);

    session.send('run the tests');
    await waitFor(() => events.some((event) => event.type === 'permission'));
    const permission = events.find((event) => event.type === 'permission');
    expect(permission).toMatchObject({ toolName: 'Bash', canAlwaysAllow: false });

    session.decide({
      requestId: (permission as { requestId: string }).requestId,
      decision: 'deny',
      message: 'Run only the unit tests',
    });
    await waitFor(() => decision !== undefined);
    expect(decision).toEqual({ behavior: 'deny', message: 'Run only the unit tests' });
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'permission_resolved', allowed: false }),
    );
  });

  it('returns AskUserQuestion answers as tool input', async () => {
    let decision: unknown;
    const questions = [
      { question: 'Which DB?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] },
    ];
    const { queryFn } = createFakeQuery(async (_turn, emit, options) => {
      decision = await options.canUseTool!('AskUserQuestion', { questions }, permissionOptions());
      emit(result);
    });
    const session = new AgentSession({
      cwd: '/repo',
      addComments: () => ({ count: 0, warnings: [] }),
      queryFn,
    });
    const events = collect(session);

    session.send('set up storage');
    await waitFor(() => events.some((event) => event.type === 'permission'));
    const permission = events.find((event) => event.type === 'permission') as {
      requestId: string;
      questions?: unknown;
    };
    expect(permission.questions).toEqual(questions);

    session.decide({
      requestId: permission.requestId,
      decision: 'answer',
      answers: { 'Which DB?': 'SQLite' },
    });
    await waitFor(() => decision !== undefined);
    expect(decision).toEqual({
      behavior: 'allow',
      updatedInput: { questions, answers: { 'Which DB?': 'SQLite' } },
    });
  });

  it('auto-allows its own diff comment tool', async () => {
    let decision: unknown;
    const { queryFn, calls } = createFakeQuery(async (_turn, emit, options) => {
      decision = await options.canUseTool!(
        'mcp__difit__add_diff_comment',
        { filePath: 'a.ts', line: 3, body: 'x' },
        permissionOptions(),
      );
      emit(result);
    });
    const session = new AgentSession({
      cwd: '/repo',
      addComments: () => ({ count: 1, warnings: [] }),
      queryFn,
    });

    session.send('comment please');
    await waitFor(() => decision !== undefined);
    expect(decision).toMatchObject({ behavior: 'allow' });
    expect(Object.keys(calls[0]!.options?.mcpServers ?? {})).toEqual(['difit']);
  });

  it('forks a resumed session only on the first query', async () => {
    const { queryFn, calls } = createFakeQuery(async (_turn, emit) => {
      emit({ type: 'system', subtype: 'init', session_id: 'forked', model: 'opus' } as SDKMessage);
      emit(result);
      await Promise.resolve();
    });
    const session = new AgentSession({
      cwd: '/repo',
      addComments: () => ({ count: 0, warnings: [] }),
      resume: 'original',
      fork: true,
      queryFn,
    });
    const events = collect(session);

    session.send('hello');
    await waitFor(() => events.some((event) => event.type === 'result'));
    expect(calls[0]!.options).toMatchObject({ resume: 'original', forkSession: true });
    expect(events.at(-1)).toMatchObject({ sessionId: 'forked' });
  });

  it('shows the transcript of a resumed session', async () => {
    const { queryFn } = createFakeQuery(async () => Promise.resolve());
    const history = [
      { type: 'user', message: { role: 'user', content: '<command-name>/clear</command-name>' } },
      {
        type: 'user',
        message: {
          role: 'user',
          content: '<difit-context>The diff pane shows: x</difit-context>\n\nFix add()',
        },
      },
      {
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'Fixing.' },
            { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/repo/a.py' } },
          ],
        },
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }],
        },
      },
    ].map((message) => ({ ...message, parent_tool_use_id: null, uuid: 'u', session_id: 's' }));
    const session = new AgentSession({
      cwd: '/repo',
      addComments: () => ({ count: 0, warnings: [] }),
      resume: 's',
      queryFn,
      getSessionMessagesFn: vi.fn(async () => Promise.resolve(history)) as never,
    });

    await session.loadHistory();
    const events = collect(session);

    expect(events.map((event) => event.type)).toEqual([
      'user',
      'text',
      'tool_use',
      'tool_result',
      'status',
    ]);
    expect(events[0]).toMatchObject({ type: 'user', text: 'Fix add()' });
    expect(events.at(-1)).toMatchObject({ type: 'status', state: 'idle', sessionId: 's' });
  });

  it('replays the log to late clients and clears it on reset', async () => {
    const { queryFn } = createFakeQuery(async (_turn, emit) => {
      emit(result);
      await Promise.resolve();
    });
    const session = new AgentSession({
      cwd: '/repo',
      addComments: () => ({ count: 0, warnings: [] }),
      queryFn,
    });
    const first = collect(session);
    session.send('hello');
    await waitFor(() => first.some((event) => event.type === 'result'));

    const late = collect(session);
    expect(late.map((event) => event.type)).toEqual(
      expect.arrayContaining(['user', 'result', 'status']),
    );

    session.reset();
    const afterReset = collect(session);
    expect(afterReset.map((event) => event.type)).toEqual(['reset', 'status']);
  });
});

describe('auto model routing', () => {
  // The classifier call is the string-prompt haiku query; the chat itself streams turns.
  const routingQuery = (answer: string) =>
    createFakeQuery(async (_turn, emit, options) => {
      if (options.model === 'haiku') {
        emit({ ...result, result: answer } as unknown as SDKMessage);
        return;
      }
      emit(result);
      await Promise.resolve();
    });

  const session = (queryFn: ReturnType<typeof createFakeQuery>['queryFn'], resume?: string) =>
    new AgentSession({
      cwd: '/repo',
      addComments: () => ({ count: 0, warnings: [] }),
      model: 'auto',
      ...(resume ? { resume } : {}),
      queryFn,
    });

  it('runs a routine first message on sonnet', async () => {
    const { queryFn, calls } = routingQuery('routine');
    const chat = session(queryFn);
    chat.send('fix the typo in README');
    await waitFor(() => calls.some((call) => call.options?.model === 'sonnet'));
    const classifier = calls.find((call) => call.options?.model === 'haiku');
    expect(classifier?.options?.maxTurns).toBe(1);
    expect(classifier?.prompt).toContain('fix the typo');
  });

  it('runs an engineering first message on opus', async () => {
    const { queryFn, calls } = routingQuery('engineering');
    const chat = session(queryFn);
    chat.send('the diff pane goes blank after a rebase, debug it');
    await waitFor(() => calls.some((call) => call.options?.model === 'opus'));
    expect(calls.some((call) => call.options?.model === 'sonnet')).toBe(false);
  });

  it('does not classify a resumed session', async () => {
    const { queryFn, calls } = routingQuery('routine');
    const chat = session(queryFn, 'session-1');
    chat.send('hello again');
    await waitFor(() => calls.length === 1);
    expect(calls[0]?.options?.model).toBeUndefined();
    expect(calls[0]?.options?.resume).toBe('session-1');
  });
  it('picks a persona with the model and puts it in the system prompt', async () => {
    const { queryFn, calls } = routingQuery('engineering kubernetes');
    const picked: string[] = [];
    const chat = new AgentSession({
      cwd: '/repo',
      addComments: () => ({ count: 0, warnings: [] }),
      model: 'auto',
      persona: 'auto',
      onPersonaPicked: (persona) => picked.push(persona),
      listPersonasFn: () =>
        Promise.resolve([
          { name: 'kubernetes', description: 'k8s manifests', prompt: 'Check the overlays.' },
          { name: 'terraform', description: 'modules', prompt: 'Never apply.' },
        ]),
      queryFn,
    });
    const events = collect(chat);
    chat.send('the oauth2-proxy pod crashloops in dev');
    await waitFor(() => calls.some((call) => call.options?.model === 'opus'));

    const classifier = calls.find((call) => call.options?.model === 'haiku');
    expect(String(classifier?.options?.systemPrompt)).toContain('- terraform: modules');
    const chatCall = calls.find((call) => call.options?.model === 'opus');
    const append = (chatCall?.options?.systemPrompt as { append?: string } | undefined)?.append;
    expect(append).toContain('Persona: kubernetes\nCheck the overlays.');
    expect(append).not.toContain('Never apply.');
    expect(picked).toEqual(['kubernetes']);
    expect(events.at(-1)).toMatchObject({ type: 'status', persona: 'kubernetes' });
  });
});
