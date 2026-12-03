import type { NextFunction, Request, Response } from 'express';

// difit's servers listen on localhost without authentication, so the browser is the
// attack surface: a malicious page cannot read responses cross-origin, but DNS
// rebinding (a hostname that re-resolves to 127.0.0.1) makes its requests
// same-origin and defeats CORS entirely. The server must therefore check for itself
// that the request was addressed to a local name (Host) and, when the browser says
// where the page came from, that the page is local too (Origin).
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function isLocalHostHeader(value: string | undefined): boolean {
  if (!value) return false;
  const hostname = value.startsWith('[')
    ? value.slice(0, value.indexOf(']') + 1)
    : (value.split(':', 1)[0] ?? '');
  return LOCAL_HOSTNAMES.has(hostname.toLowerCase());
}

// No Origin header (same-origin GET, curl, server-to-server fetch) is fine; an
// explicit non-local Origin is a cross-site browser request and is refused.
export function isLocalOrigin(value: string | undefined): boolean {
  if (value === undefined) return true;
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      LOCAL_HOSTNAMES.has(url.hostname.toLowerCase())
    );
  } catch {
    // Includes `Origin: null` (sandboxed iframes, file:// pages).
    return false;
  }
}

export function localOnlyGuard(req: Request, res: Response, next: NextFunction): void {
  if (!isLocalHostHeader(req.headers.host)) {
    res.status(403).json({ error: 'difit only accepts requests addressed to localhost' });
    return;
  }
  const origin = req.headers.origin;
  if (!isLocalOrigin(origin)) {
    res.status(403).json({ error: 'difit only accepts requests from local pages' });
    return;
  }
  if (origin) {
    // A local page on another port (the Vite dev client, the hub) may read responses.
    res.header('Access-Control-Allow-Origin', origin);
    res.header('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept');
      res.sendStatus(204);
      return;
    }
  }
  next();
}
