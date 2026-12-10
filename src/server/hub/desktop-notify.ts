import { execFile } from 'child_process';
import { existsSync } from 'fs';

import type { HubChat } from '../../types/hub.js';

export type ChatAlert = 'waiting' | 'finished';

// Whether a chat's change deserves a desktop notification: it started waiting for you, or a turn
// finished. Never for the chat on screen (selected, with the hub page focused).
export function chatAlert(
  before: HubChat | undefined,
  after: HubChat,
  onScreen: boolean,
): ChatAlert | undefined {
  if (onScreen) return undefined;
  if (after.state === 'waiting' && before?.state !== 'waiting') return 'waiting';
  if (after.state === 'idle' && before?.state === 'running') return 'finished';
  return undefined;
}

// The hub page's browser, from its user agent, so clicking a notification brings it forward.
// Chromium browsers that copy Chrome's user agent (Arc, Brave) map to Chrome.
export function browserBundleId(userAgent: string): string | undefined {
  if (/\bOPR\//.test(userAgent)) return 'com.operasoftware.Opera';
  if (/\bEdg\//.test(userAgent)) return 'com.microsoft.edgemac';
  if (/\bFirefox\//.test(userAgent)) return 'org.mozilla.firefox';
  if (/\bChrome\//.test(userAgent)) return 'com.google.Chrome';
  if (/\bSafari\//.test(userAgent)) return 'com.apple.Safari';
  return undefined;
}

const NOTIFIERS = ['/opt/homebrew/bin/terminal-notifier', '/usr/local/bin/terminal-notifier'];

// A macOS notification from the hub process itself, so no browser permission is involved.
// `group` replaces the previous notification of the same group; `clickUrl` is POSTed on click.
export function sendDesktopNotification(options: {
  title: string;
  message: string;
  group: string;
  activate?: string;
  clickUrl?: string;
}): void {
  if (process.platform !== 'darwin') return;
  const notifier = NOTIFIERS.find((path) => existsSync(path));
  if (notifier) {
    execFile(
      notifier,
      [
        '-title',
        options.title,
        '-message',
        options.message,
        '-group',
        options.group,
        ...(options.activate ? ['-activate', options.activate] : []),
        // The URL is built by the hub from its port and a numeric id: nothing user-supplied.
        ...(options.clickUrl ? ['-execute', `curl -s -X POST '${options.clickUrl}'`] : []),
      ],
      () => undefined,
    );
    return;
  }
  execFile(
    'osascript',
    [
      '-e',
      `display notification ${JSON.stringify(options.message)} with title ${JSON.stringify(options.title)}`,
    ],
    () => undefined,
  );
}
