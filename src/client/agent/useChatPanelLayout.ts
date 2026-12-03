import { useCallback, useEffect, useState } from 'react';

import { CHAT_PANEL_DEFAULT_WIDTH, CHAT_PANEL_MAX_WIDTH, CHAT_PANEL_MIN_WIDTH } from './ChatPanel';

const WIDTH_KEY = 'difit.chatPanelWidth';
const OPEN_KEY = 'difit.chatPanelOpen';

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore localStorage errors (e.g. disabled storage).
  }
}

function clampWidth(width: number): number {
  const max = Math.min(
    CHAT_PANEL_MAX_WIDTH,
    Math.max(CHAT_PANEL_MIN_WIDTH, window.innerWidth - 400),
  );
  return Math.max(CHAT_PANEL_MIN_WIDTH, Math.min(max, width));
}

export function useChatPanelLayout() {
  const [isOpen, setIsOpen] = useState(() => readStorage(OPEN_KEY) !== 'false');
  const [width, setWidth] = useState(() => {
    const stored = Number(readStorage(WIDTH_KEY));
    return clampWidth(Number.isFinite(stored) && stored > 0 ? stored : CHAT_PANEL_DEFAULT_WIDTH);
  });
  const [isResizing, setIsResizing] = useState(false);

  useEffect(() => writeStorage(OPEN_KEY, String(isOpen)), [isOpen]);
  useEffect(() => writeStorage(WIDTH_KEY, String(width)), [width]);

  const startResize = useCallback(
    (event: React.MouseEvent) => {
      event.preventDefault();
      setIsResizing(true);
      const startX = event.clientX;
      const startWidth = width;
      const handleMove = (move: MouseEvent) =>
        setWidth(clampWidth(startWidth - (move.clientX - startX)));
      const handleUp = () => {
        setIsResizing(false);
        document.removeEventListener('mousemove', handleMove);
        document.removeEventListener('mouseup', handleUp);
      };
      document.addEventListener('mousemove', handleMove);
      document.addEventListener('mouseup', handleUp);
    },
    [width],
  );

  return { isOpen, setIsOpen, width, isResizing, startResize };
}
