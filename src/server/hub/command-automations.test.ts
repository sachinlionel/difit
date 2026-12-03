import { describe, expect, it } from 'vitest';

import { dueNow } from './command-automations.js';
import type { StoredCommand } from './hub-store.js';

function command(overrides: Partial<StoredCommand>): StoredCommand {
  return { id: 'x', name: 'x', cwd: '/', command: ['true'], daily: true, ...overrides };
}

function at(hours: number, minutes = 0): number {
  const date = new Date();
  date.setHours(hours, minutes, 0, 0);
  return date.getTime();
}

const lastRun = (when: number) => ({ at: when, exitCode: 0, durationMs: 1, outputTail: '' });

describe('dueNow', () => {
  it('never runs a command that is not daily', () => {
    expect(dueNow(command({ daily: false, at: '09:00' }), at(10))).toBe(false);
  });

  describe('without a time of day', () => {
    it('runs when it never ran', () => {
      expect(dueNow(command({}), at(10))).toBe(true);
    });

    it('waits out the minimum gap, so a hub restart never doubles up', () => {
      expect(dueNow(command({ lastRun: lastRun(at(10) - 60_000) }), at(10))).toBe(false);
      expect(dueNow(command({ lastRun: lastRun(at(10) - 21 * 60 * 60_000) }), at(10))).toBe(true);
    });
  });

  describe('with at "09:00"', () => {
    const entry = (overrides: Partial<StoredCommand> = {}) =>
      command({ at: '09:00', ...overrides });

    it('does not run before the time', () => {
      expect(dueNow(entry(), at(8, 59))).toBe(false);
    });

    it('runs at or after the time', () => {
      expect(dueNow(entry(), at(9))).toBe(true);
      expect(dueNow(entry(), at(16))).toBe(true);
    });

    it('runs only once per day', () => {
      expect(dueNow(entry({ lastRun: lastRun(at(9, 1)) }), at(9, 2))).toBe(false);
      expect(dueNow(entry({ lastRun: lastRun(at(9, 1)) }), at(17))).toBe(false);
    });

    it('runs again the next day, even if yesterday ran late', () => {
      const yesterdayLate = at(23) - 24 * 60 * 60_000;
      expect(dueNow(entry({ lastRun: lastRun(yesterdayLate) }), at(9))).toBe(true);
    });
  });
});
