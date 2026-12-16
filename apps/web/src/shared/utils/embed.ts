import type { ParentMessage } from '@agentlab/core/t3-frontend';
import { EMBED_PARAM, EMBED_VALUE, T3_APP_ORIGIN, t3Tokens } from '@agentlab/core/embed-rules';

/* The hub framed by the T3 desktop's custom frontend ("embed mode"): which pages are, what the page tells its frame
 * and what it accepts back (only from the desktop's own origin). */

export const EMBED_KEY = 'agentlab.embed'; // sessionStorage: kept while this tab navigates

export const asksEmbed = (search: string): boolean => new URLSearchParams(search).get(EMBED_PARAM) === EMBED_VALUE;

/** The page's address as the frame is told it: its path and query without the embed marker, which stays on its own. */
export function shownPath(pathname: string, search: string, hash: string): string {
  const query = new URLSearchParams(search);
  query.delete(EMBED_PARAM);
  const rest = query.toString();
  return `${pathname}${rest ? `?${rest}` : ''}${hash}`;
}

/** Where the frame may send the page: a path of this hub, never another address. */
const isPath = (path: string): boolean => path.startsWith('/') && !path.startsWith('//') && !path.includes('\\');

/** What the frame says, when it is the desktop's origin and the message is one the hub knows. */
export function fromParent(origin: string, data: unknown): ParentMessage | null {
  if (origin !== T3_APP_ORIGIN || typeof data !== 'object' || data === null) return null;
  const m = data as Partial<Record<'source' | 'type' | 'scheme' | 'path' | 'tokens', unknown>>;
  if (m.source !== 't3') return null;
  if (m.type === 'theme' && (m.scheme === 'light' || m.scheme === 'dark')) {
    return { source: 't3', type: 'theme', scheme: m.scheme, tokens: t3Tokens(m.tokens) };
  }
  if (m.type === 'go' && typeof m.path === 'string' && isPath(m.path)) {
    return { source: 't3', type: 'go', path: m.path };
  }
  return null;
}

/** An address the hub may ask the frame to open outside the app: http(s) only. */
export function externalHref(href: string, base: string): string | null {
  try {
    const url = new URL(href, base);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}
