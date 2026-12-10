import { useEffect, useState } from 'react';

import type { HubChat, HubEvent, HubSnapshot, HubTodo } from '../../types/hub';
import {
  applyResolvedTheme,
  resolveThemePreference,
  type ColorVisionMode,
} from '../utils/appearanceTheme';

type Appearance = { theme?: 'light' | 'dark' | 'auto'; colorVision?: ColorVisionMode };

// The hub follows difit's appearance settings (shared with every worktree view) and can
// switch the color mode for all of them.
export function useHubAppearance() {
  const [appearance, setAppearance] = useState<Appearance | null>(null);

  useEffect(() => {
    fetch('/api/user-settings')
      .then((response) => response.json() as Promise<{ client?: { appearance?: Appearance } }>)
      .then((config) => setAppearance(config.client?.appearance ?? {}))
      .catch(() => setAppearance({}));
  }, []);

  useEffect(() => {
    if (appearance) {
      applyResolvedTheme(
        resolveThemePreference(appearance.theme),
        appearance.colorVision ?? 'normal',
      );
    }
  }, [appearance]);

  const update = async (patch: Appearance) => {
    // Re-read first: a worktree view may have changed other appearance settings since.
    const config = (await fetch('/api/user-settings').then((response) => response.json())) as {
      client?: { appearance?: Appearance };
    };
    const next = { ...config.client?.appearance, ...patch };
    setAppearance(next);
    await fetch('/api/user-settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client: { appearance: next } }),
    });
  };

  return {
    colorVision: appearance?.colorVision ?? 'normal',
    theme: resolveThemePreference(appearance?.theme),
    setColorVision: (colorVision: ColorVisionMode) => update({ colorVision }),
    setTheme: (theme: 'light' | 'dark') => update({ theme }),
  };
}

export async function hubRequest<T>(
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<T> {
  const response = await fetch(`/api/hub/${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
  });
  const payload = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) {
    throw new Error(payload.error ?? `Request failed: ${response.status}`);
  }
  return payload;
}

export function useHubSnapshot() {
  const [snapshot, setSnapshot] = useState<HubSnapshot | null>(null);
  // Live todo list: chats add todos server-side, so the stream keeps every open page current.
  const [todos, setTodos] = useState<HubTodo[] | null>(null);
  const [connected, setConnected] = useState(false);
  // A clicked desktop notification: the worktree to open (the object changes on every click).
  const [selectRequest, setSelectRequest] = useState<{ path: string } | null>(null);

  useEffect(() => {
    const source = new EventSource('/api/hub/stream');
    source.onopen = () => setConnected(true);
    source.onerror = () => setConnected(false);
    source.onmessage = (message) => {
      const event = JSON.parse(message.data as string) as HubEvent;
      if (event.type === 'snapshot') {
        setSnapshot(event.snapshot);
      } else if (event.type === 'todos') {
        setTodos(event.todos);
      } else if (event.type === 'select') {
        setSelectRequest({ path: event.path });
      } else {
        setSnapshot((current) =>
          current
            ? { ...current, chats: { ...current.chats, [event.chat.path]: event.chat } }
            : current,
        );
      }
    };
    return () => source.close();
  }, []);

  // Tells the hub whether this page is in front (that chat then needs no notification) and which
  // browser it is (a clicked notification brings it forward).
  useEffect(() => {
    const report = () =>
      void hubRequest('POST', 'presence', {
        active: document.visibilityState === 'visible' && document.hasFocus(),
        userAgent: navigator.userAgent,
      }).catch(() => undefined);
    report();
    window.addEventListener('focus', report);
    window.addEventListener('blur', report);
    document.addEventListener('visibilitychange', report);
    return () => {
      window.removeEventListener('focus', report);
      window.removeEventListener('blur', report);
      document.removeEventListener('visibilitychange', report);
    };
  }, []);

  return { snapshot, connected, todos, selectRequest };
}

export function chatDot(chat: HubChat | undefined): { className: string; label: string } | null {
  if (!chat) return null;
  if (chat.state === 'waiting') return { className: 'bg-github-warning', label: 'Waiting for you' };
  if (chat.state === 'running') {
    return { className: 'bg-github-warning animate-pulse', label: 'Working' };
  }
  if (chat.state === 'error') return { className: 'bg-github-danger', label: 'Failed to start' };
  if (chat.unread) return { className: 'bg-github-info', label: 'Finished' };
  if (chat.state === 'starting')
    return { className: 'bg-github-text-muted animate-pulse', label: 'Starting' };
  if (chat.state === 'idle') return { className: 'bg-github-accent', label: 'Chat open' };
  if (chat.sessionId) {
    return { className: 'border border-github-text-muted', label: 'Saved chat' };
  }
  return null;
}

export function timeAgo(ms: number): string {
  if (!ms) return '';
  const minutes = Math.round((Date.now() - ms) / 60_000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  return days < 30 ? `${days}d` : `${Math.round(days / 30)}mo`;
}
