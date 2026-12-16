/* "Open T3": a chat's link is the T3 app's (t3code://threads/<environment>/<thread>). It opens in the app when one of
 * this device's kind is paired with that agent and hasn't failed here; otherwise, or when the app doesn't open, on the
 * web through the hub's redirect, which lands on the same chat signed in (pairing this browser on the way). */

export interface T3Agent {
  agent: string;
  environment: string;
  phone: boolean; // the T3 iPhone app is paired with it
  desktop: boolean; // the T3 desktop app is
}

export type Device = 'phone' | 'desktop';

export type Opening =
  | { app: string; web: string } // the app first, the web if it doesn't open
  | { web: string }
  | { href: string }; // a link this can't improve: as it is

const THREAD = /^t3code:\/\/threads\/([^/?#]+)\/([^/?#]+)$/;

/** The thread a chat link points at: the app's own link, or the hub's redirect to a thread's path. */
export function threadOf(href: string): { threadId: string; environmentId: string } | null {
  const own = THREAD.exec(href);
  if (own) return { environmentId: decodeURIComponent(own[1] ?? ''), threadId: decodeURIComponent(own[2] ?? '') };
  if (!/^\/api\/agents\/[\w-]+\/t3\?/.test(href)) return null;
  const to = new URLSearchParams(href.slice(href.indexOf('?') + 1)).get('to') ?? '';
  const m = /^\/threads\/([^/?#]+)\/([^/?#]+)$/.exec(to);
  return m ? { environmentId: decodeURIComponent(m[1] ?? ''), threadId: decodeURIComponent(m[2] ?? '') } : null;
}

/** The hub's redirect to the agent's T3 on the web, at `path` (its home by default). */
export function webRoute(agent: string, path = '/'): string {
  const at = `/api/agents/${encodeURIComponent(agent)}/t3`;
  return path === '/' ? at : `${at}?to=${encodeURIComponent(path)}`;
}

/** A chat's app link or the hub's redirect: what only openT3 opens right. */
export const isT3Link = (href: string) => href.startsWith('t3code:') || /^\/api\/agents\/[\w-]+\/t3(\?|$)/.test(href);

/** iPhones, iPads (which say Macintosh but take touch) and Android phones run the phone app. */
export function deviceOf(userAgent: string, touchPoints = 0): Device {
  if (/iPhone|iPad|iPod|Android/i.test(userAgent)) return 'phone';
  return userAgent.includes('Macintosh') && touchPoints > 1 ? 'phone' : 'desktop';
}

/** `agents`: the viewer's own agents with their apps (undefined while unknown); `appFailed`: the app didn't open here
 * lately. A chat of an agent that isn't the viewer's opens as it is, as before. */
export function opening(
  href: string,
  agents: readonly T3Agent[] | undefined,
  device: Device,
  appFailed: boolean,
): Opening {
  const m = THREAD.exec(href);
  const found = m ? agents?.find((a) => a.environment === decodeURIComponent(m[1] ?? '')) : undefined;
  if (!m || !found) return { href };
  const web = webRoute(found.agent, `/threads/${m[1] ?? ''}/${m[2] ?? ''}`);
  return found[device] && !appFailed ? { app: href, web } : { web };
}
