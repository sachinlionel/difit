import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { useHubChatOnly } from './useHubChatOnly';

const realParent = window.parent;
const hub = {} as Window;

const send = (source: unknown, chatOnly: boolean) =>
  act(() => {
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'difit-hub:chat-only', chatOnly },
        source: source as Window,
      }),
    );
  });

describe('useHubChatOnly', () => {
  afterEach(() => {
    Object.defineProperty(window, 'parent', { value: realParent, configurable: true });
  });

  it('follows the hub that embeds this page', () => {
    Object.defineProperty(window, 'parent', { value: hub, configurable: true });
    const { result } = renderHook(() => useHubChatOnly());

    send(hub, true);
    expect(result.current).toBe(true);
    send(hub, false);
    expect(result.current).toBe(false);
  });

  it('ignores messages from any other window', () => {
    Object.defineProperty(window, 'parent', { value: hub, configurable: true });
    const { result } = renderHook(() => useHubChatOnly());

    send({} as Window, true);
    expect(result.current).toBe(false);
  });
});
