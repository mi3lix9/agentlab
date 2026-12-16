// What the gate reads from a request: cookies, and where to send someone next without ever leaving the site.
import type { Headers } from '@/features/sessions/utils/types.ts';

// A cookie's value from the Cookie header ('' if absent); quoted values are unquoted, a later copy wins.
export function cookie(header: string | undefined, name: string): string {
  let found = '';
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0 || part.slice(0, eq).trim() !== name) continue;
    const value = part.slice(eq + 1).trim();
    found = value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
  }
  return found;
}

// The path and query of a forwarded URI.
export function splitUri(raw = '/'): { path: string; query: string } {
  const hash = raw.indexOf('#');
  const noHash = hash < 0 ? raw : raw.slice(0, hash);
  const q = noHash.indexOf('?');
  const path = q < 0 ? noHash : noHash.slice(0, q);
  return { path: path || '/', query: q < 0 ? '' : noHash.slice(q + 1) };
}

export function isT3Path(uri: string | undefined): boolean {
  const { path } = splitUri(uri);
  return !(path === '/_agentlab' || path.startsWith('/_agentlab/'));
}

function hasControlOrBackslash(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x5c) return true;
  }
  return false;
}

// A same-site path only, never `//host` or `/\host` (an open redirect); else '/'.
export function safePath(next: string): string {
  const ok = next.startsWith('/') && !next.startsWith('//') && !hasControlOrBackslash(next);
  return ok ? next : '/';
}

export function safeNext(query: string): string {
  return safePath(new URLSearchParams(query).get('next') || '/');
}

// A browser navigation (sent to sign in) rather than a script (told 401); GET and HEAD only.
export function wantsPage(h: Headers): boolean {
  if (!['GET', 'HEAD'].includes((h['x-forwarded-method'] || 'GET').toUpperCase())) return false;
  const mode = (h['sec-fetch-mode'] ?? '').trim().toLowerCase();
  if (mode) return mode === 'navigate';
  return (h.accept ?? '').includes('text/html');
}
