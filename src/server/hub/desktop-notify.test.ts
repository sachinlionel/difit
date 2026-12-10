import { describe, expect, it } from 'vitest';

import type { HubChat } from '../../types/hub.js';

import { browserBundleId, chatAlert } from './desktop-notify.js';

const chat = (state: HubChat['state']): HubChat => ({ path: '/a', state });

describe('chatAlert', () => {
  it('alerts when a chat starts waiting or finishes a turn off screen', () => {
    expect(chatAlert(chat('running'), chat('waiting'), false)).toBe('waiting');
    expect(chatAlert(undefined, chat('waiting'), false)).toBe('waiting');
    expect(chatAlert(chat('running'), chat('idle'), false)).toBe('finished');
  });

  it('stays quiet on screen and when nothing changed', () => {
    expect(chatAlert(chat('running'), chat('idle'), true)).toBeUndefined();
    expect(chatAlert(chat('waiting'), chat('waiting'), false)).toBeUndefined();
    expect(chatAlert(chat('starting'), chat('idle'), false)).toBeUndefined();
  });
});

describe('browserBundleId', () => {
  it('maps the hub page browser to its macOS app', () => {
    const chrome = 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/140.0 Safari/537.36';
    expect(browserBundleId(`${chrome} OPR/124.0`)).toBe('com.operasoftware.Opera');
    expect(browserBundleId(chrome)).toBe('com.google.Chrome');
    expect(browserBundleId('Mozilla/5.0 (Macintosh) Version/18.0 Safari/605.1.15')).toBe(
      'com.apple.Safari',
    );
    expect(browserBundleId('curl/8')).toBeUndefined();
  });
});
