// Wire format between the difit server's Claude session and the chat panel.

export type AgentPermissionMode = 'default' | 'auto' | 'acceptEdits' | 'plan' | 'bypassPermissions';

export type AgentState = 'idle' | 'running';

// How hard the chat is nudged toward the smallest change (see src/server/lean.ts).
export type LeanLevel = 'off' | 'lite' | 'full';
export const LEAN_LEVELS: readonly LeanLevel[] = ['off', 'lite', 'full'];
export const NEXT_LEAN: Record<LeanLevel, LeanLevel> = { off: 'lite', lite: 'full', full: 'off' };

// A persona appended to the chat's system prompt (see src/server/personas.ts). The chat's setting
// is a persona name, "none", or "auto" (picked from the first message, like the model).
export const AUTO_PERSONA = 'auto';
export const NO_PERSONA = 'none';
export interface AgentPersona {
  name: string;
  description: string;
}

// A model the account can use, as Claude Code reports it (see AgentSession's supportedModels call).
export interface AgentModel {
  value: string;
  label: string;
  // The concrete id an alias row resolves to, e.g. "opus" -> "claude-opus-5-5".
  resolvedModel?: string;
  description?: string;
}

interface AgentQuestionOption {
  label: string;
  description?: string;
}

export interface AgentQuestion {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: AgentQuestionOption[];
}

// An image pasted or dropped into the chat, as base64 bytes without a data: prefix.
export interface AgentImageAttachment {
  mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  data: string;
}

export const AGENT_IMAGE_MEDIA_TYPES: AgentImageAttachment['mediaType'][] = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
];
// The Anthropic API caps an image at 5MB of bytes; base64 is bytes * 4/3.
export const AGENT_IMAGE_MAX_BASE64 = Math.ceil((5 * 1024 * 1024 * 4) / 3);
export const AGENT_IMAGE_MAX_COUNT = 8;

export type AgentEventBody =
  | {
      type: 'status';
      state: AgentState;
      mode: AgentPermissionMode;
      lean: LeanLevel;
      persona: string;
      personas: AgentPersona[];
      models: AgentModel[];
      model?: string;
      sessionId?: string;
      cwd: string;
      // Context tokens the last assistant turn occupied (input + cache + output).
      tokens?: number;
      // The history was just compacted; its new size is unknown until the next turn.
      compacted?: boolean;
    }
  | { type: 'user'; text: string; images?: AgentImageAttachment[] }
  | { type: 'text'; text: string; parentId?: string }
  | { type: 'text_delta'; delta: string }
  | { type: 'thinking'; text: string }
  | {
      type: 'tool_use';
      toolUseId: string;
      name: string;
      input: Record<string, unknown>;
      parentId?: string;
    }
  | { type: 'tool_result'; toolUseId: string; isError: boolean; content: string }
  | {
      type: 'permission';
      requestId: string;
      toolName: string;
      input: Record<string, unknown>;
      reason?: string;
      canAlwaysAllow: boolean;
      questions?: AgentQuestion[];
    }
  | { type: 'permission_resolved'; requestId: string; allowed: boolean }
  | {
      type: 'result';
      ok: boolean;
      durationMs: number;
      costUsd?: number;
      numTurns: number;
      error?: string;
    }
  | { type: 'error'; message: string }
  | { type: 'reset' };

export type AgentEvent = AgentEventBody & { seq: number; at: string };

export type AgentPermissionDecision =
  | { requestId: string; decision: 'allow' | 'always' }
  | { requestId: string; decision: 'deny'; message?: string }
  | { requestId: string; decision: 'answer'; answers: Record<string, string> };
