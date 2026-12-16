import { EventEmitter } from 'events';
import { readFileSync } from 'fs';
import { join } from 'path';
import { PassThrough } from 'stream';

import { describe, expect, it } from 'vitest';

import type { AgentEvent } from '../types/agent.js';

import { CursorAgentSession, mapCursorLine } from './cursor-session.js';

// Real cursor-agent stream-json output (Grok reading a file), with the temp path replaced.
const STREAM = readFileSync(join(__dirname, '__fixtures__', 'cursor-stream.jsonl'), 'utf8');

describe('mapCursorLine', () => {
  it('turns a real Grok turn into the chat panel events', () => {
    const events = STREAM.split('\n').flatMap((line) => mapCursorLine(line).events);
    expect(events.map((event) => event.type)).toEqual([
      'tool_use',
      'tool_use',
      'tool_result',
      'tool_result',
      'text',
      'result',
    ]);
    expect(events[1]).toMatchObject({ name: 'Read', input: { path: '/repo/note.txt' } });
    expect(events[2]).toMatchObject({ isError: false });
    expect(events[4]).toEqual({ type: 'text', text: 'hello grok' });
    expect(events[5]).toMatchObject({ type: 'result', ok: true });
    expect(mapCursorLine(STREAM.split('\n')[0] ?? '').sessionId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('ignores lines that are not JSON', () => {
    expect(mapCursorLine('Starting login process...')).toEqual({ events: [] });
  });
});

// A stand-in for cursor-agent: prints the captured stream, then exits.
function fakeSpawn(calls: string[][]) {
  return ((_command: string, args: string[]) => {
    calls.push(args);
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => true,
    });
    setTimeout(() => {
      child.stdout.end(STREAM);
      setTimeout(() => child.emit('close', 0, null), 5);
    }, 1);
    return child;
  }) as never;
}

async function settle(session: CursorAgentSession) {
  for (let i = 0; i < 200 && session.isRunning; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('CursorAgentSession', () => {
  it('resumes the same chat, briefs once, and maps chat modes to cursor-agent flags', async () => {
    const calls: string[][] = [];
    const events: AgentEvent[] = [];
    const session = new CursorAgentSession({
      cwd: '/repo',
      spawnFn: fakeSpawn(calls),
      listPersonasFn: () => Promise.resolve([]),
    });
    session.addClient({ write: (chunk) => events.push(JSON.parse(chunk.slice(6)) as AgentEvent) });

    session.send('first');
    await settle(session);
    await session.setMode('acceptEdits');
    session.send('second');
    await settle(session);

    const [first, second] = calls;
    expect(first).toEqual(expect.arrayContaining(['cursor-grok-4.6-high', '--trust']));
    expect(first).not.toContain('--resume');
    expect(first).not.toContain('--force');
    expect(first?.at(-1)).toMatch(/^<instructions>[\s\S]*<\/instructions>\n\nfirst$/);
    expect(second).toEqual(expect.arrayContaining(['--resume', '--force']));
    // The mode changed, so the instructions are repeated once for the new mode.
    expect(second?.at(-1)).toMatch(/^<instructions>[\s\S]*second$/);
    expect(events.filter((event) => event.type === 'result')).toHaveLength(2);
    expect(events.at(-1)).toMatchObject({ type: 'status', state: 'idle' });
    await session.setMode('plan');
    session.send('third');
    await settle(session);
    expect(calls[2]).toEqual(expect.arrayContaining(['--mode', 'plan']));
    expect(calls[2]).not.toContain('--force');
  });

  it('turns down images and permission answers it cannot handle', () => {
    const session = new CursorAgentSession({
      cwd: '/repo',
      spawnFn: fakeSpawn([]),
      listPersonasFn: () => Promise.resolve([]),
    });
    expect(() => session.send('look', undefined, [{ mediaType: 'image/png', data: 'x' }])).toThrow(
      'Images are not supported',
    );
    expect(() => session.decide({ requestId: 'r', decision: 'allow' })).toThrow();
  });
});
