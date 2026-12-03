import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { describe, expect, it } from 'vitest';

import { HubStore, sanitizeApps } from './hub-store.js';

describe('sanitizeApps', () => {
  it('trims names, keeps ids and accepts http and https', () => {
    expect(sanitizeApps([{ id: 'a', name: '  Jira ', url: 'https://x.atlassian.net' }])).toEqual([
      { id: 'a', name: 'Jira', url: 'https://x.atlassian.net/' },
    ]);
  });

  it('rejects other schemes, bad URLs and empty names', () => {
    expect(() => sanitizeApps([{ name: 'x', url: 'javascript:alert(1)' }])).toThrow(/http/);
    expect(() => sanitizeApps([{ name: 'x', url: 'nope' }])).toThrow(/Invalid URL/);
    expect(() => sanitizeApps([{ name: ' ', url: 'https://a.com' }])).toThrow(/name/);
    expect(() => sanitizeApps('x')).toThrow(/list/);
  });
});

describe('HubStore apps', () => {
  it('seeds defaults once and persists edits', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-apps-'));
    try {
      const path = join(dir, 'hub.json');
      const store = new HubStore(path);
      expect(store.apps().map((app) => app.name)).toContain('GitHub');
      store.setApps([{ name: 'Only', url: 'https://example.com' }]);
      expect(new HubStore(path).apps().map((app) => app.name)).toEqual(['Only']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
