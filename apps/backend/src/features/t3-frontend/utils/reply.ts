// What the frontend server answers, as data: the watch, the config, a file or the page, signed when the desktop asked.
import { T3_THREAD_PATH } from '@agentlab/core/embed-rules';
import type { FrontendConfig } from '@agentlab/core/t3-frontend';
import { INDEX_TYPE, isAsset, typeOf } from './assets.ts';
import type { Served } from './files.ts';
import { CHALLENGE, HEADER, WATCH_PATH, fileHeaders, isProxiedPath, sha256Hex, type Identity } from './protocol.ts';

export const CONFIG_PATH = '/agentlab.json';
// The hub's two reads the overlay makes, answered from here so the page never fetches across origins.
export const HUB_NAV_PATH = '/agentlab/nav';
export const HUB_THREAD_PATH = '/agentlab/thread';
const MAX_THREAD = 200; // the hub's own limit for a chat id

// What a request is for: nothing the server answers, the watch, the runtime config, or a file of the build (the page when
// the path is no asset: the app routes by its hash, so any other path is the same page).
export type Want =
  | { kind: 'none' }
  | { kind: 'watch'; challenge: string }
  | { kind: 'config' }
  | { kind: 'hub'; target: string | null } // the hub path (and query) to read; null: no such read
  | { kind: 'file'; pathname: string };

// Only GET; the T3 server's paths are never ours; the watch only with a challenge.
export function wantOf(method: string, url: URL, challenge: string | null): Want {
  if (method !== 'GET' || isProxiedPath(url.pathname)) return { kind: 'none' };
  const valid = challenge !== null && CHALLENGE.test(challenge);
  if (url.pathname === WATCH_PATH) return valid ? { kind: 'watch', challenge } : { kind: 'none' };
  if (url.pathname === CONFIG_PATH) return { kind: 'config' };
  if (url.pathname === HUB_NAV_PATH) return { kind: 'hub', target: '/api/nav' };
  if (url.pathname === HUB_THREAD_PATH) {
    const thread = (url.searchParams.get('thread') ?? '').trim();
    return {
      kind: 'hub',
      target: thread && thread.length <= MAX_THREAD ? `${T3_THREAD_PATH}?thread=${encodeURIComponent(thread)}` : null,
    };
  }
  return { kind: 'file', pathname: url.pathname };
}

export const challengeOf = (headers: Headers): string | null => {
  const given = headers.get(HEADER);
  return given !== null && CHALLENGE.test(given) ? given : null;
};

export interface Reply {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

export interface Signing {
  identity: Identity;
  instance: string;
  challenge: string | null; // null: nobody asked for a signature
  url: URL;
}

// A reply with its body; signed (the desktop's proof over the path, status, type and bytes) when there is a challenge.
export function reply(
  signing: Signing,
  status: number,
  type: string,
  body: Uint8Array,
  cache = 'no-cache', // a signed reply is always no-store
  digest = sha256Hex(body),
): Reply {
  const { identity, instance, challenge, url } = signing;
  if (challenge === null) return { status, headers: { 'Content-Type': type, 'Cache-Control': cache }, body };
  return {
    status,
    headers: fileHeaders(identity, instance, challenge, url.pathname + url.search, status, type, digest),
    body,
  };
}

export const configReply = (signing: Signing, config: FrontendConfig): Reply =>
  reply(signing, 200, 'application/json', new TextEncoder().encode(JSON.stringify(config)));

export const textReply = (signing: Signing, status: number, text: string): Reply =>
  reply(signing, status, 'text/plain; charset=utf-8', new TextEncoder().encode(text));

// A file as it is sent: compressed, when it is, for the asker's browser to open before the proof is checked.
function servedReply(signing: Signing, type: string, file: Served): Reply {
  const made = reply(signing, 200, type, file.body, 'no-cache', file.digest);
  const encoded = file.encoding ? { 'Content-Encoding': file.encoding } : {};
  return { ...made, headers: { ...made.headers, ...encoded, Vary: 'Accept-Encoding' } };
}

// The reply to a file that was read (undefined: no such file): a missing asset is a 404, any other missing path is the page.
export function fileReply(
  signing: Signing,
  pathname: string,
  file: Served | undefined,
  page: Served | undefined,
): Reply {
  if (file) return servedReply(signing, typeOf(pathname), file);
  if (isAsset(pathname) || !page) return textReply(signing, 404, 'not found');
  return servedReply(signing, INDEX_TYPE, page);
}
