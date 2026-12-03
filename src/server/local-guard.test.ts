import { describe, expect, it } from 'vitest';

import { isLocalHostHeader, isLocalOrigin, localOnlyGuard } from './local-guard.js';

import type { NextFunction, Request, Response } from 'express';

function run(headers: Record<string, string | undefined>, method = 'POST') {
  const req = { headers, method } as unknown as Request;
  const result = {
    status: undefined as number | undefined,
    body: undefined as unknown,
    headers: {} as Record<string, string>,
    nexted: false,
  };
  const res = {
    status(code: number) {
      result.status = code;
      return this;
    },
    json(body: unknown) {
      result.body = body;
      return this;
    },
    header(name: string, value: string) {
      result.headers[name] = value;
      return this;
    },
    sendStatus(code: number) {
      result.status = code;
      return this;
    },
  } as unknown as Response;
  const next: NextFunction = () => {
    result.nexted = true;
  };
  localOnlyGuard(req, res, next);
  return result;
}

describe('local-guard', () => {
  it('accepts local Host headers and rejects foreign or missing ones', () => {
    expect(isLocalHostHeader('localhost:4960')).toBe(true);
    expect(isLocalHostHeader('127.0.0.1:4987')).toBe(true);
    expect(isLocalHostHeader('[::1]:4960')).toBe(true);
    expect(isLocalHostHeader('LOCALHOST')).toBe(true);
    expect(isLocalHostHeader('evil.example:4960')).toBe(false);
    expect(isLocalHostHeader('localhost.evil.example')).toBe(false);
    expect(isLocalHostHeader(undefined)).toBe(false);
    expect(isLocalHostHeader('')).toBe(false);
  });

  it('accepts absent or local Origins and rejects foreign or opaque ones', () => {
    expect(isLocalOrigin(undefined)).toBe(true);
    expect(isLocalOrigin('http://localhost:5173')).toBe(true);
    expect(isLocalOrigin('http://127.0.0.1:4960')).toBe(true);
    expect(isLocalOrigin('https://evil.example')).toBe(false);
    expect(isLocalOrigin('http://localhost.evil.example')).toBe(false);
    expect(isLocalOrigin('null')).toBe(false);
    expect(isLocalOrigin('file:///tmp/x')).toBe(false);
  });

  it('lets a plain local request through', () => {
    const result = run({ host: 'localhost:4960' });
    expect(result.nexted).toBe(true);
    expect(result.status).toBeUndefined();
  });

  it('rejects a DNS-rebound request (foreign Host)', () => {
    const result = run({ host: 'rebound.evil.example:4960' });
    expect(result.nexted).toBe(false);
    expect(result.status).toBe(403);
  });

  it('rejects a cross-site request (foreign Origin) even with a local Host', () => {
    const result = run({ host: 'localhost:4960', origin: 'https://evil.example' });
    expect(result.nexted).toBe(false);
    expect(result.status).toBe(403);
  });

  it('echoes a local cross-port Origin so the dev client can read responses', () => {
    const result = run({ host: 'localhost:4960', origin: 'http://localhost:5173' });
    expect(result.nexted).toBe(true);
    expect(result.headers['Access-Control-Allow-Origin']).toBe('http://localhost:5173');
  });

  it('answers the CORS preflight for a local Origin without reaching routes', () => {
    const result = run({ host: 'localhost:4960', origin: 'http://localhost:5173' }, 'OPTIONS');
    expect(result.nexted).toBe(false);
    expect(result.status).toBe(204);
    expect(result.headers['Access-Control-Allow-Methods']).toContain('POST');
  });
});
