import { useCallback, useEffect, useReducer, useState } from 'react';

import type {
  AgentEvent,
  AgentImageAttachment,
  AgentPermissionDecision,
  AgentPermissionMode,
  LeanLevel,
} from '../../types/agent';
import { resolveEventSourceUrl } from '../utils/eventSourceUrl';

import { agentReducer, initialAgentViewState, type AgentViewState } from './agentReducer';

export interface AgentSessionApi {
  enabled: boolean;
  connected: boolean;
  // False when a newer difit tab took over the chat; this tab then drops its stream.
  active: boolean;
  claim: () => void;
  view: AgentViewState;
  send: (text: string, diffContext?: string, images?: AgentImageAttachment[]) => Promise<void>;
  decide: (decision: AgentPermissionDecision) => Promise<void>;
  interrupt: () => Promise<void>;
  compact: () => Promise<void>;
  reset: () => Promise<void>;
  setMode: (mode: AgentPermissionMode) => Promise<void>;
  setModel: (model: string) => Promise<void>;
  setLean: (lean: LeanLevel) => Promise<void>;
  setPersona: (persona: string) => Promise<void>;
}

async function callAgent(method: 'POST' | 'PUT', path: string, body?: unknown) {
  const response = await fetch(`/api/agent/${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  if (!response.ok) {
    const payload = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(payload.error ?? `Request failed: ${response.status}`);
  }
}

export function useAgentSession(): AgentSessionApi {
  const [enabled, setEnabled] = useState(false);
  const [connected, setConnected] = useState(false);
  const [view, dispatch] = useReducer(agentReducer, initialAgentViewState);
  const [active, setActive] = useState(true);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/agent/info')
      .then((response) => (response.ok ? response.json() : { enabled: false }))
      .then((info: { enabled?: boolean }) => {
        if (!cancelled) setEnabled(info.enabled === true);
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Browsers allow ~6 connections per host, and every tab holds a few SSE streams open. With
  // stale tabs around, requests like sending a message would queue forever, so only the newest
  // tab keeps the chat stream.
  useEffect(() => {
    if (!enabled || typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel('difit-agent');
    channel.onmessage = (message) => {
      if ((message.data as { type?: string }).type === 'claim') setActive(false);
    };
    channel.postMessage({ type: 'claim' });
    return () => channel.close();
  }, [enabled]);

  // A freshly loaded tab claims the chat, and the reload also refreshes its paused diff view.
  const claim = useCallback(() => window.location.reload(), []);

  useEffect(() => {
    if (!enabled || !active) {
      setConnected(false);
      return;
    }
    const source = new EventSource(resolveEventSourceUrl('/api/agent/stream'));
    // The server replays its whole log on every (re)connect, so start from scratch each time.
    source.onopen = () => {
      dispatch({ type: 'clear' });
      setConnected(true);
    };
    source.onmessage = (message) => {
      try {
        dispatch({ type: 'event', event: JSON.parse(message.data as string) as AgentEvent });
      } catch (error) {
        console.error('Bad agent event:', error);
      }
    };
    source.onerror = () => setConnected(false);
    return () => source.close();
  }, [enabled, active]);

  const send = useCallback(
    (text: string, diffContext?: string, images?: AgentImageAttachment[]) =>
      callAgent('POST', 'message', { text, diffContext, images }),
    [],
  );
  const decide = useCallback(
    (decision: AgentPermissionDecision) => callAgent('POST', 'permission', decision),
    [],
  );
  const interrupt = useCallback(() => callAgent('POST', 'interrupt'), []);
  const compact = useCallback(() => callAgent('POST', 'compact'), []);
  const reset = useCallback(() => callAgent('POST', 'reset'), []);
  const setMode = useCallback(
    (mode: AgentPermissionMode) => callAgent('PUT', 'settings', { mode }),
    [],
  );
  const setModel = useCallback((model: string) => callAgent('PUT', 'settings', { model }), []);
  const setLean = useCallback((lean: LeanLevel) => callAgent('PUT', 'settings', { lean }), []);
  const setPersona = useCallback(
    (persona: string) => callAgent('PUT', 'settings', { persona }),
    [],
  );

  return {
    enabled,
    connected,
    active,
    claim,
    view,
    send,
    decide,
    interrupt,
    compact,
    reset,
    setMode,
    setModel,
    setLean,
    setPersona,
  };
}
