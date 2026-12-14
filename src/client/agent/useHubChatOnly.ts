import { useEffect, useState } from 'react';

// True while the difit hub (this page's parent window) shows a notebook in place of the diff and
// wants just the chat. Messages from any other window are ignored.
export function useHubChatOnly(): boolean {
  const [chatOnly, setChatOnly] = useState(false);
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (window.parent === window || event.source !== window.parent) return;
      const data = event.data as { type?: unknown; chatOnly?: unknown } | null;
      if (data?.type === 'difit-hub:chat-only') setChatOnly(data.chatOnly === true);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);
  return chatOnly;
}
