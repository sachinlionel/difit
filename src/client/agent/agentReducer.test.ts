import { describe, expect, it } from 'vitest';

import type { AgentEvent, AgentEventBody } from '../../types/agent';

import { agentReducer, initialAgentViewState, pendingPermissions } from './agentReducer';

let seq = 0;
const event = (body: AgentEventBody): { type: 'event'; event: AgentEvent } => ({
  type: 'event',
  event: { ...body, seq: ++seq, at: '2026-10-28T00:00:00.000Z' },
});

function run(...bodies: AgentEventBody[]) {
  return bodies.reduce((view, body) => agentReducer(view, event(body)), initialAgentViewState);
}

describe('agentReducer', () => {
  it('accumulates streaming text and replaces it with the final block', () => {
    const streaming = run(
      { type: 'text_delta', delta: 'Hel' },
      { type: 'text_delta', delta: 'lo' },
    );
    expect(streaming.streaming).toBe('Hello');

    const final = agentReducer(streaming, event({ type: 'text', text: 'Hello.' }));
    expect(final.streaming).toBe('');
    expect(final.items).toEqual([expect.objectContaining({ kind: 'text', text: 'Hello.' })]);
  });

  it('attaches tool results to their tool call', () => {
    const view = run(
      { type: 'tool_use', toolUseId: 't1', name: 'Bash', input: { command: 'ls' } },
      { type: 'tool_result', toolUseId: 't1', isError: false, content: 'a.ts' },
    );
    expect(view.items).toEqual([
      expect.objectContaining({
        kind: 'tool',
        id: 't1',
        result: { isError: false, content: 'a.ts' },
      }),
    ]);
  });

  it('tracks pending permissions until they are resolved', () => {
    const asked = run({
      type: 'permission',
      requestId: 'p1',
      toolName: 'Bash',
      input: { command: 'rm -rf build' },
      canAlwaysAllow: true,
    });
    expect(pendingPermissions(asked)).toHaveLength(1);

    const resolved = agentReducer(
      asked,
      event({ type: 'permission_resolved', requestId: 'p1', allowed: true }),
    );
    expect(pendingPermissions(resolved)).toHaveLength(0);
    expect(resolved.items[0]).toMatchObject({ kind: 'permission', resolved: 'allowed' });
  });

  it('counts finished turns across a reset', () => {
    const done = run(
      { type: 'user', text: 'hi' },
      { type: 'result', ok: true, durationMs: 10, numTurns: 1 },
    );
    expect(done.turnsCompleted).toBe(1);

    const reset = agentReducer(done, event({ type: 'reset' }));
    expect(reset.items).toEqual([]);
    expect(reset.turnsCompleted).toBe(1);
  });
});
