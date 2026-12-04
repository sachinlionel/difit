import { describe, expect, it } from 'vitest';

import { LEAN_REVIEW_PROMPT, leanAppend } from './lean.js';

describe('leanAppend', () => {
  it('adds nothing when off', () => {
    expect(leanAppend('off')).toBe('');
  });

  it('gives lite the short ladder with the safety guard', () => {
    const text = leanAppend('lite');
    expect(text).toContain('already in this codebase');
    expect(text).toContain('Never cut validation, error handling, security or accessibility');
    expect(text).not.toContain('Prefer deleting code');
    expect(text).toContain('ships with one small test');
  });

  it('gives full the numbered ladder plus the deletion rule', () => {
    const text = leanAppend('full');
    expect(text).toContain('1. Does this need to exist?');
    expect(text).toContain('7. Only then: the minimum that works.');
    expect(text).toContain('Prefer deleting code. Justify every new file or dependency.');
    expect(text).toContain('ships with one small test');
    expect(text).toContain('List every place the change must reach');
    expect(text).toContain('Never cut validation, error handling, security or accessibility');
  });

  it('asks the review for a delete-list with file:line and the rung', () => {
    expect(LEAN_REVIEW_PROMPT).toContain('file:line');
    expect(LEAN_REVIEW_PROMPT).toContain('which rung applies');
    expect(LEAN_REVIEW_PROMPT).toContain('Do not flag settings that only spell out a default');
  });

  it('asks the review for a security list next to the delete-list', () => {
    expect(LEAN_REVIEW_PROMPT).toContain('Security: file:line');
    expect(LEAN_REVIEW_PROMPT).toContain('Untrusted input');
  });
});
