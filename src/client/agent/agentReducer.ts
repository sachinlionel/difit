import type {
  AgentEvent,
  AgentImageAttachment,
  AgentPermissionMode,
  AgentModel,
  AgentPersona,
  LeanLevel,
  AgentQuestion,
  AgentState,
} from '../../types/agent';

export type ChatItem =
  | { kind: 'user'; id: string; text: string; images?: AgentImageAttachment[] }
  | { kind: 'text'; id: string; text: string; parentId?: string }
  | { kind: 'thinking'; id: string; text: string }
  | {
      kind: 'tool';
      id: string;
      name: string;
      input: Record<string, unknown>;
      parentId?: string;
      result?: { isError: boolean; content: string };
    }
  | {
      kind: 'permission';
      id: string;
      toolName: string;
      input: Record<string, unknown>;
      reason?: string;
      canAlwaysAllow: boolean;
      questions?: AgentQuestion[];
      resolved?: 'allowed' | 'denied';
    }
  | {
      kind: 'result';
      id: string;
      ok: boolean;
      durationMs: number;
      costUsd?: number;
      numTurns: number;
      error?: string;
    }
  | { kind: 'error'; id: string; text: string };

export interface AgentViewState {
  items: ChatItem[];
  // Text of the assistant block currently streaming in, replaced by its final `text` item.
  streaming: string;
  state: AgentState;
  mode: AgentPermissionMode;
  lean: LeanLevel;
  persona: string;
  personas: AgentPersona[];
  models: AgentModel[];
  model?: string;
  sessionId?: string;
  cwd?: string;
  // Context tokens the conversation occupies, from the last status event.
  tokens?: number;
  // Just compacted; the new size arrives with the next turn.
  compacted?: boolean;
  // Bumped whenever a turn ends, so the diff view can refresh after Claude's edits.
  turnsCompleted: number;
}

export const initialAgentViewState: AgentViewState = {
  items: [],
  streaming: '',
  state: 'idle',
  mode: 'default',
  lean: 'off',
  persona: 'auto',
  personas: [],
  models: [],
  turnsCompleted: 0,
};

export type AgentAction = { type: 'clear' } | { type: 'event'; event: AgentEvent };

export function agentReducer(view: AgentViewState, action: AgentAction): AgentViewState {
  if (action.type === 'clear') {
    return { ...initialAgentViewState, turnsCompleted: view.turnsCompleted };
  }

  const event = action.event;
  const id = `e${event.seq}`;
  switch (event.type) {
    case 'status':
      return {
        ...view,
        state: event.state,
        mode: event.mode,
        lean: event.lean,
        persona: event.persona,
        personas: event.personas,
        models: event.models,
        cwd: event.cwd,
        ...(event.model ? { model: event.model } : {}),
        tokens: event.tokens,
        compacted: event.compacted,
        sessionId: event.sessionId,
        streaming: event.state === 'idle' ? '' : view.streaming,
      };
    case 'user':
      return {
        ...view,
        items: [
          ...view.items,
          { kind: 'user', id, text: event.text, ...(event.images ? { images: event.images } : {}) },
        ],
      };
    case 'text_delta':
      return { ...view, streaming: view.streaming + event.delta };
    case 'text':
      return {
        ...view,
        streaming: event.parentId ? view.streaming : '',
        items: [
          ...view.items,
          {
            kind: 'text',
            id,
            text: event.text,
            ...(event.parentId ? { parentId: event.parentId } : {}),
          },
        ],
      };
    case 'thinking':
      return { ...view, items: [...view.items, { kind: 'thinking', id, text: event.text }] };
    case 'tool_use':
      return {
        ...view,
        streaming: event.parentId ? view.streaming : '',
        items: [
          ...view.items,
          {
            kind: 'tool',
            id: event.toolUseId,
            name: event.name,
            input: event.input,
            ...(event.parentId ? { parentId: event.parentId } : {}),
          },
        ],
      };
    case 'tool_result':
      return {
        ...view,
        items: view.items.map((item) =>
          item.kind === 'tool' && item.id === event.toolUseId
            ? { ...item, result: { isError: event.isError, content: event.content } }
            : item,
        ),
      };
    case 'permission':
      return {
        ...view,
        items: [
          ...view.items,
          {
            kind: 'permission',
            id: event.requestId,
            toolName: event.toolName,
            input: event.input,
            canAlwaysAllow: event.canAlwaysAllow,
            ...(event.reason ? { reason: event.reason } : {}),
            ...(event.questions ? { questions: event.questions } : {}),
          },
        ],
      };
    case 'permission_resolved':
      return {
        ...view,
        items: view.items.map((item) =>
          item.kind === 'permission' && item.id === event.requestId
            ? { ...item, resolved: event.allowed ? 'allowed' : 'denied' }
            : item,
        ),
      };
    case 'result':
      return {
        ...view,
        streaming: '',
        turnsCompleted: view.turnsCompleted + 1,
        items: [
          ...view.items,
          {
            kind: 'result',
            id,
            ok: event.ok,
            durationMs: event.durationMs,
            numTurns: event.numTurns,
            ...(event.costUsd !== undefined ? { costUsd: event.costUsd } : {}),
            ...(event.error ? { error: event.error } : {}),
          },
        ],
      };
    case 'error':
      return { ...view, items: [...view.items, { kind: 'error', id, text: event.message }] };
    case 'reset':
      return { ...initialAgentViewState, turnsCompleted: view.turnsCompleted };
  }
}

export function pendingPermissions(view: AgentViewState) {
  return view.items.filter(
    (item): item is Extract<ChatItem, { kind: 'permission' }> =>
      item.kind === 'permission' && item.resolved === undefined,
  );
}
