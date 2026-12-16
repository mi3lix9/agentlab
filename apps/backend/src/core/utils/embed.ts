// What the T3 desktop's custom frontend may do with the hub: frame a page (embed mode) and read a few answers from its own
// origin. Nothing else about the hub's replies changes, and no sign-in rule does.
import { EMBED_PARAM, EMBED_VALUE, T3_APP_ORIGIN, T3_THREAD_PATH } from '@agentlab/core/embed-rules';

// The only answers the desktop's origin may read: the Needs-you count's source, the nav and a chat's issue.
const READABLE = new Set(['/api/overview', '/api/nav', T3_THREAD_PATH]);
const FRAME_BY = `frame-ancestors ${T3_APP_ORIGIN}`;

export interface Asked {
  readonly method: string;
  readonly url: string; // path and query
  readonly origin: string | undefined;
  readonly dest: string | undefined; // Sec-Fetch-Dest
}

// A page asked for in embed mode: with `?embed=t3`, or loaded into a frame (a reload of a page that was embedded).
export function embedded(url: string, dest: string | undefined): boolean {
  return new URL(url, 'http://hub').searchParams.get(EMBED_PARAM) === EMBED_VALUE || dest === 'iframe';
}

// Who may frame the reply: the desktop's origin in embed mode, nobody otherwise.
export function framing(asked: Pick<Asked, 'url' | 'dest'>): Record<string, string> {
  return embedded(asked.url, asked.dest) ? { 'Content-Security-Policy': FRAME_BY } : { 'X-Frame-Options': 'DENY' };
}

// The desktop's origin reads a readable answer, without credentials (the hub knows the desktop by its network place),
// never writing: a preflight for a GET is answered, any other method gets nothing.
export function readAccess(asked: Pick<Asked, 'method' | 'url' | 'origin'>): Record<string, string> {
  if (asked.origin !== T3_APP_ORIGIN || (asked.method !== 'GET' && asked.method !== 'OPTIONS')) return {};
  if (!READABLE.has(new URL(asked.url, 'http://hub').pathname.replace(/\/+$/, ''))) return {};
  return {
    'Access-Control-Allow-Origin': T3_APP_ORIGIN,
    'Access-Control-Allow-Methods': 'GET',
    Vary: 'Origin',
  };
}
