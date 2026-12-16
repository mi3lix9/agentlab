// The pure half of the Agentlab surface: config, hub paths, the postMessage bridge and the environment match.
// No T3 imports, so `bun test` runs it outside T3's tree.

export interface AgentlabConfig {
  hub: string; // the hub's origin: what the frame loads from and its messages are checked against
  version: string;
}

export interface AgentlabPlace {
  key: 'needs' | 'docket' | 'agents' | 'companions' | 'system';
  label: string;
  path: string; // the hub path it opens
}

export const PLACES: readonly AgentlabPlace[] = [
  { key: 'needs', label: 'Needs you', path: '/' },
  { key: 'docket', label: 'Docket', path: '/docket' },
  { key: 'agents', label: 'Agents', path: '/agents' },
  { key: 'companions', label: 'Companions', path: '/companions' },
  { key: 'system', label: 'System', path: '/system' },
];

// the first path segments of the hub's system pages
const SYSTEM_SEGMENTS = new Set([
  'system',
  'status',
  'activity',
  'manage',
  'services',
  'config',
  'storage',
  'cleanup',
  'jobs',
  'secrets',
  'notifications',
  'display',
]);

const ID = /^[\w.:@-]{1,200}$/;

/** The config /agentlab.json holds, or null when it is missing or its hub is not an http(s) origin. */
export function parseConfig(value: unknown): AgentlabConfig | null {
  if (typeof value !== 'object' || value === null) return null;
  const { hub, version } = value as { hub?: unknown; version?: unknown };
  if (typeof hub !== 'string') return null;
  let url: URL;
  try {
    url = new URL(hub);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  return { hub: url.origin, version: typeof version === 'string' ? version : '' };
}

/** A hub path (`/docket/KEY-1?x=1`) as it may be loaded in the frame, or null for anything else. */
export function normalizeHubPath(path: unknown): string | null {
  if (typeof path !== 'string' || path.length > 2048) return null;
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') || path.includes('#')) return null;
  if ([...path].some((char) => char.charCodeAt(0) < 32)) return null;
  const [pathname = '/', ...rest] = path.split('?');
  const query = new URLSearchParams(rest.join('?'));
  query.delete('embed');
  const search = query.toString();
  return search ? `${pathname}?${search}` : pathname;
}

/** The URL the frame loads: the hub path in embed mode. */
export function embedUrl(hubOrigin: string, path: string): string {
  const [pathname = '/', search = ''] = (normalizeHubPath(path) ?? '/').split('?');
  const query = new URLSearchParams(search);
  query.set('embed', 't3');
  return `${hubOrigin}${pathname}?${query.toString()}`;
}

export interface AgentlabRouteParts {
  splat: string; // the path after /agentlab/, as the hub wrote it
  q: string | undefined; // the hub's query string
}

export function routeFromHubPath(path: string): AgentlabRouteParts {
  const [pathname = '/', ...rest] = (normalizeHubPath(path) ?? '/').split('?');
  return { splat: pathname.slice(1), q: rest.length > 0 ? rest.join('?') : undefined };
}

export function hubPathFromRoute(splat: string | undefined, q: string | undefined): string {
  const path = `/${(splat ?? '').replace(/^\/+/, '')}`;
  return normalizeHubPath(q ? `${path}?${q}` : path) ?? '/';
}

/** The sidebar place a hub path belongs to, if any. */
export function placeOfPath(path: string): AgentlabPlace['key'] | null {
  const first = (normalizeHubPath(path) ?? '/').split('?')[0]?.split('/')[1] ?? '';
  if (first === '') return 'needs';
  if (first === 'docket' || first === 'agents' || first === 'companions') return first;
  // People has no place of its own: the hub reaches it from Companions
  if (first === 'channels' || first === 'people') return 'companions';
  return SYSTEM_SEGMENTS.has(first) ? 'system' : null;
}

// What the hub is told of T3's look: each token's name for the hub, T3's own variable it is read from and what kind of
// value it is. T3's variables (not its Tailwind names) so a custom theme and Increase Contrast come through as drawn.
export type ThemeToken =
  | 'background'
  | 'foreground'
  | 'card'
  | 'popover'
  | 'muted'
  | 'mutedForeground'
  | 'accent'
  | 'border'
  | 'input'
  | 'primary'
  | 'primaryForeground'
  | 'ring'
  | 'error'
  | 'errorForeground'
  | 'success'
  | 'successForeground'
  | 'warning'
  | 'warningForeground'
  | 'info'
  | 'infoForeground'
  | 'radius'
  | 'controlRadius'
  | 'topbar'
  | 'gutter'
  | 'fontSans'
  | 'fontMono'
  | 'scale';

export interface ThemeSource {
  token: ThemeToken;
  from: string; // the CSS variable on <html>
  kind: 'color' | 'length' | 'font';
}

export const THEME_SOURCES: readonly ThemeSource[] = [
  { token: 'background', from: '--background', kind: 'color' },
  { token: 'foreground', from: '--contrast-foreground', kind: 'color' },
  { token: 'card', from: '--card', kind: 'color' },
  { token: 'popover', from: '--popover', kind: 'color' },
  { token: 'muted', from: '--muted', kind: 'color' },
  { token: 'mutedForeground', from: '--contrast-muted-foreground', kind: 'color' },
  { token: 'accent', from: '--contrast-accent', kind: 'color' },
  { token: 'border', from: '--contrast-border', kind: 'color' },
  { token: 'input', from: '--contrast-input', kind: 'color' },
  { token: 'primary', from: '--primary', kind: 'color' },
  { token: 'primaryForeground', from: '--primary-foreground', kind: 'color' },
  { token: 'ring', from: '--contrast-ring', kind: 'color' },
  { token: 'error', from: '--error', kind: 'color' },
  { token: 'errorForeground', from: '--error-foreground', kind: 'color' },
  { token: 'success', from: '--success', kind: 'color' },
  { token: 'successForeground', from: '--success-foreground', kind: 'color' },
  { token: 'warning', from: '--warning', kind: 'color' },
  { token: 'warningForeground', from: '--warning-foreground', kind: 'color' },
  { token: 'info', from: '--info', kind: 'color' },
  { token: 'infoForeground', from: '--info-foreground', kind: 'color' },
  { token: 'radius', from: '--radius', kind: 'length' },
  { token: 'controlRadius', from: '--control-radius', kind: 'length' },
  { token: 'topbar', from: '--workspace-topbar-height', kind: 'length' },
  { token: 'gutter', from: '--workspace-gutter', kind: 'length' },
];

/** The tokens' values as the browser resolved them (colours as rgb or color(), lengths in px), by name; a value that
 * is empty, or a length that did not resolve to px, is left out and the hub keeps its own. */
export function themeTokens(
  read: (source: ThemeSource) => string,
  fonts: { sans: string; mono: string },
  rootFontPx: number,
): ThemeTokens {
  const out: ThemeTokens = {};
  for (const source of THEME_SOURCES) {
    const value = read(source).trim();
    if (value === '' || (source.kind === 'length' && !/^\d+(?:\.\d+)?px$/.test(value))) continue;
    out[source.token] = value;
  }
  if (fonts.sans.trim() !== '') out.fontSans = fonts.sans.trim();
  if (fonts.mono.trim() !== '') out.fontMono = fonts.mono.trim();
  if (Number.isFinite(rootFontPx) && rootFontPx > 0) out.scale = String(Math.round((rootFontPx / 16) * 1000) / 1000);
  return out;
}

/** An address the hub asks T3 to open outside the app: http(s) only, nothing T3 or the machine would run. */
export function externalUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

export type HubMessage =
  | { type: 'ready' }
  | { type: 'shown' }
  | { type: 'open-url'; url: string }
  | { type: 'navigate'; path: string }
  | { type: 'open-thread'; threadId: string; environmentId: string | undefined; t3Url: string | undefined }
  | { type: 'title'; title: string }
  | { type: 'badge'; count: number };

export type ThemeTokens = Partial<Record<ThemeToken, string>>;

export type ParentMessage =
  | { source: 't3'; type: 'theme'; scheme: 'light' | 'dark'; tokens: ThemeTokens }
  | { source: 't3'; type: 'go'; path: string };

export const themeMessage = (scheme: 'light' | 'dark', tokens: ThemeTokens = {}): ParentMessage => ({
  source: 't3',
  type: 'theme',
  scheme,
  tokens,
});
export const goMessage = (path: string): ParentMessage => ({ source: 't3', type: 'go', path });

const text = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined;

/** What the hub's frame said, or null when it is not from the hub's origin or not a message of the contract. */
export function parseHubMessage(data: unknown, origin: string, hubOrigin: string): HubMessage | null {
  if (origin !== hubOrigin || typeof data !== 'object' || data === null) return null;
  const m = data as Record<string, unknown>;
  if (m['source'] !== 'agentlab') return null;
  switch (m['type']) {
    case 'ready':
      return { type: 'ready' };
    case 'shown':
      return { type: 'shown' };
    case 'open-url': {
      const url = externalUrl(m['url']);
      return url === null ? null : { type: 'open-url', url };
    }
    case 'navigate': {
      const path = normalizeHubPath(m['path']);
      return path === null ? null : { type: 'navigate', path };
    }
    case 'open-thread': {
      const threadId = text(m['threadId'], 200);
      if (threadId === undefined || !ID.test(threadId)) return null;
      const environmentId = text(m['environmentId'], 200);
      return {
        type: 'open-thread',
        threadId,
        environmentId: environmentId !== undefined && ID.test(environmentId) ? environmentId : undefined,
        t3Url: text(m['t3Url'], 2048),
      };
    }
    case 'title': {
      const title = text(typeof m['title'] === 'string' ? m['title'].trim() : m['title'], 200);
      // a path is not a name: the sidebar's name for the section stands in
      return title === undefined || title.startsWith('/') ? null : { type: 'title', title };
    }
    case 'badge': {
      const count = m['count'];
      return typeof count === 'number' && Number.isInteger(count) && count >= 0 && count <= 9999
        ? { type: 'badge', count }
        : null;
    }
    default:
      return null;
  }
}

export interface KnownEnvironment {
  environmentId: string;
  displayUrl: string | null;
}

const hostOf = (value: string | null | undefined): string | null => {
  if (!value) return null;
  try {
    return new URL(value.includes('://') ? value : `https://${value}`).host;
  } catch {
    return null;
  }
};

/** The T3 environment a thread belongs to: the one the hub named, else the one at the agent's T3 URL, else the primary
 * one, else the first. */
export function pickEnvironment(
  environments: readonly KnownEnvironment[],
  want: { environmentId?: string | undefined; t3Url?: string | undefined },
  primaryId: string | null,
): string | null {
  const named = environments.find((e) => e.environmentId === want.environmentId);
  if (named) return named.environmentId;
  const host = hostOf(want.t3Url);
  const byUrl = host === null ? undefined : environments.find((e) => hostOf(e.displayUrl) === host);
  if (byUrl) return byUrl.environmentId;
  const primary = environments.find((e) => e.environmentId === primaryId);
  return (primary ?? environments[0])?.environmentId ?? null;
}

/** Where the overlay asks the hub: its own origin's frontend server, which asks the hub (never a cross-origin fetch). */
export const NAV_URL = '/agentlab/nav';
export const THREAD_URL = '/agentlab/thread';

/** Why a read of the hub gave nothing. */
export type HubMiss =
  { kind: 'timeout' } | { kind: 'network' } | { kind: 'status'; status: number } | { kind: 'shape' };

/** The sentence the sidebar's tooltip gives for a miss. */
export function missText(miss: HubMiss): string {
  switch (miss.kind) {
    case 'timeout':
      return 'Timed out waiting for the frontend server';
    case 'network':
      return 'Network error: the frontend server did not answer';
    case 'shape':
      return 'The hub answered with something unexpected';
    case 'status':
      if (miss.status === 502) return 'HTTP 502: the frontend server could not reach the hub';
      if (miss.status === 504) return 'HTTP 504: the hub did not answer the frontend server in time';
      return `HTTP ${miss.status}`;
  }
}

/** The Needs-you count the hub's /api/nav reports, or null for anything else. */
export function needsCount(nav: unknown): number | null {
  if (typeof nav !== 'object' || nav === null) return null;
  const attention = (nav as { attention?: unknown }).attention;
  return typeof attention === 'number' && Number.isFinite(attention) && attention >= 0 ? Math.floor(attention) : null;
}

export interface ThreadLink {
  kind: 'docket' | 'task';
  label: string;
  title: string;
  path: string;
}

/** The hub pages a thread belongs to (GET /api/t3/thread), as the chips list them. */
export function parseThreadLinks(value: unknown): ThreadLink[] {
  if (typeof value !== 'object' || value === null) return [];
  const { docket, task } = value as { docket?: unknown; task?: unknown };
  const out: ThreadLink[] = [];
  const read = (entry: unknown): { key: string; title: string; path: string } | null => {
    if (typeof entry !== 'object' || entry === null) return null;
    const e = entry as { key?: unknown; title?: unknown; path?: unknown };
    const path = normalizeHubPath(e.path);
    if (path === null || typeof e.title !== 'string') return null;
    return { key: typeof e.key === 'string' ? e.key : '', title: e.title, path };
  };
  const issue = read(docket);
  if (issue)
    out.push({
      kind: 'docket',
      label: issue.key ? `Docket ${issue.key}` : 'Docket',
      title: issue.title,
      path: issue.path,
    });
  const job = read(task);
  if (job) out.push({ kind: 'task', label: 'Companion task', title: job.title, path: job.path });
  return out;
}

/** What the polls so far say about the hub: a miss is counted, and only a run of them is "unreachable". */
export interface Reach {
  reachable: boolean | null; // null before the first answer
  misses: number; // consecutive polls without an answer
  since: number | null; // when the first of those missed
}

export const REACH_START: Reach = { reachable: null, misses: 0, since: null };

// a timeout, a laptop waking or a network blip is one or two misses; a hub that is down keeps missing
const MISSES_TO_DOWN = 3;
const DOWN_AFTER_MS = 20_000;
const POLL_MS = 60_000;
const RETRY_MS = 5_000;
const DOWN_RETRY_MS = 15_000;

/** The reach after a poll: an answer clears everything, a miss counts, and enough of them over a window flip it. */
export function reachAfter(reach: Reach, answered: boolean, now: number): Reach {
  if (answered) return { reachable: true, misses: 0, since: null };
  const since = reach.since ?? now;
  const misses = reach.misses + 1;
  const down = misses >= MISSES_TO_DOWN && now - since >= DOWN_AFTER_MS;
  return { reachable: down ? false : reach.reachable, misses, since };
}

/** How long until the next poll: a normal wait when the hub answered, a quick retry while it is missing. */
export function pollDelay(reach: Reach): number {
  if (reach.misses === 0) return POLL_MS;
  return reach.reachable === false ? DOWN_RETRY_MS : RETRY_MS;
}

const FRAME_WAIT_MS = 20_000;
const FRAME_WAIT_LIVE_MS = 45_000;

/** How long the hub's frame may take to say it is ready: longer when the polls say the hub answers (a slow first
 * load of its page is not a hub that is down). */
export function frameWaitMs(hubAnswers: boolean | null): number {
  return hubAnswers === true ? FRAME_WAIT_LIVE_MS : FRAME_WAIT_MS;
}
