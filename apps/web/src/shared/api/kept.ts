// The installed app opens from this device: its page and scripts, which the service worker (public/sw.js) answers with,
// and what its main screens last showed. The hub is asked at once behind them. What is kept belongs to one person on
// one build: a sign-in that ran out, someone else's, or a day gone by drops it.
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { beforeReload, openedOld } from '@/shared/utils/newVersion';
import { holdReads, readFirst } from './first';

const PAGE_CACHE = 'hub-page'; // sw.js reads these names
const ASSET_CACHE = 'hub-assets';
const PAGE = '/kept/page';
const ANSWERS = '/kept/answers';
const MARK = '<meta name="hub-kept" content="1">';
const FIRST = /<script type="application\/json" id="hub-first">.*?<\/script>/s;
const KEEP_MS = 86_400_000;
// kept answers arrive this old: past every query's staleTime, so each is read again, and short of the shell's "lost"
const OLD_MS = 61_000;
const QUIET_MS = 3000; // a page's own reads are over by then
const REFUSED = new Set([401, 403]);

// What the main screens show; never a form's page, a secret, a log or a message's page.
const SCREENS = new Set(['nav', 'overview', 'now', 'agents', 'agent', 'companion', 'channels', 't3-apps']);
const AGENT_PARTS = new Set(['nudges', 'paused-chats', 'watches', 'failed-chats']);
const DOCKET_PARTS = new Set<unknown>(['boards', 'board', 'inbox']);

let dropped = false; // a reload follows, and leaving the page keeps nothing more

interface Kept {
  at: number;
  viewer: string;
  answers: [QueryKey, unknown][];
}

const meta = (name: string, page: Document = document) =>
  page.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content ?? '';

/** Whether a read's answer is one of the main screens', which this device may keep. */
export function keeps(key: QueryKey): boolean {
  const [screen, part] = key;
  if (screen === 'docket') return DOCKET_PARTS.has(part);
  return typeof screen === 'string' && (SCREENS.has(screen) ? key.length <= 2 : AGENT_PARTS.has(screen));
}

/** Drops all of it: the next open asks the hub, and its sign-in. */
export async function dropKept(): Promise<void> {
  dropped = true;
  if (!('caches' in window)) return;
  await Promise.all([caches.delete(PAGE_CACHE), caches.delete(ASSET_CACHE)]);
  const worker = await navigator.serviceWorker.getRegistration();
  await worker?.navigationPreload.enable();
}

const pageAnswer = () =>
  fetch(location.pathname, { headers: { Accept: 'text/html' }, cache: 'no-store', redirect: 'manual' });

async function keepFiles(paths: string[]): Promise<void> {
  const assets = await caches.open(ASSET_CACHE);
  const had = new Set((await assets.keys()).map((r) => new URL(r.url).pathname));
  const files = new Set(paths.filter((path) => path.startsWith('/assets/') && !had.has(path)));
  await assets.addAll([...files]);
}

// The page as the hub sent it, without the answers inside, and every script it runs, so it never opens half.
async function keepPage(sent: Response, html: string): Promise<void> {
  if (dropped) return;
  const page = new DOMParser().parseFromString(html, 'text/html');
  if (meta('hub-build', page) !== meta('hub-build')) return; // newer than this page and its answers: the next open keeps it
  const named = [...page.querySelectorAll('script[src], link[href]')].map(
    (el) => el.getAttribute('src') ?? el.getAttribute('href') ?? '',
  );
  await keepFiles(named);
  const headers = new Headers(sent.headers);
  headers.delete('Content-Encoding');
  headers.delete('Content-Length');
  const pages = await caches.open(PAGE_CACHE);
  await pages.put(PAGE, new Response(html.replace(FIRST, '').replace('</head>', `${MARK}</head>`), { headers }));
  const worker = await navigator.serviceWorker.getRegistration();
  await worker?.navigationPreload.disable(); // the kept page answers; asked too, the hub would make a page for nobody
}

async function keepAnswers(client: QueryClient): Promise<void> {
  if (dropped) return;
  const pages = await caches.open(PAGE_CACHE);
  if (!(await pages.match(PAGE))) return;
  const kept: Kept = {
    at: Date.now(),
    viewer: meta('hub-viewer'),
    answers: client
      .getQueryCache()
      .getAll()
      .filter((q) => q.state.status === 'success' && keeps(q.queryKey))
      .map((q) => [q.queryKey, q.state.data]),
  };
  await pages.put(ANSWERS, Response.json(kept));
  // the scripts of the screens opened since
  await keepFiles(performance.getEntriesByType('resource').map((e) => new URL(e.name).pathname));
}

/** Whether this page came from the device, not the hub. */
export const openedKept = () => meta('hub-kept') !== '';

/** Shows what the device kept, and reads the page from the hub behind it: the answers inside go to the first reads. */
export async function openKept(client: QueryClient): Promise<void> {
  holdReads(checked(pageAnswer()));
  const found = await caches.match(ANSWERS, { cacheName: PAGE_CACHE });
  const kept = found ? ((await found.json()) as Kept) : undefined;
  if (kept && kept.viewer === meta('hub-viewer') && Date.now() - kept.at < KEEP_MS)
    for (const [key, answer] of kept.answers) client.setQueryData(key, answer, { updatedAt: Date.now() - OLD_MS });
}

// The hub's own page against the kept one: whose it is, which build, and the answers inside it.
async function checked(asked: Promise<Response>): Promise<void> {
  const sent = await asked.catch(() => undefined);
  if (!sent) return; // no way to the hub: the screens say so themselves
  if (sent.type === 'opaqueredirect' || REFUSED.has(sent.status)) return startOver();
  if (!sent.ok) return; // the hub restarts
  const page = new DOMParser().parseFromString(await sent.text(), 'text/html');
  if (meta('hub-viewer', page) !== meta('hub-viewer')) return startOver();
  readFirst(page);
  openedOld(meta('hub-build', page));
}

async function startOver(): Promise<void> {
  await dropKept();
  location.reload();
}

/** Keeps this page for the next open, and what the screens show: once each is quiet, and whenever the app is left. */
export function startKeeping(client: QueryClient): void {
  if (!('caches' in window) || !('serviceWorker' in navigator)) return;
  beforeReload(dropKept);
  let hasPage = openedKept();
  const keep = async () => {
    if (!hasPage) {
      const sent = await pageAnswer();
      if (!sent.ok) return;
      await keepPage(sent, await sent.text());
      hasPage = true;
    }
    await keepAnswers(client);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const soon = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void keep().catch(() => undefined), QUIET_MS);
  };
  soon();
  client.getQueryCache().subscribe((e) => {
    if (e.type === 'added' && keeps(e.query.queryKey as QueryKey)) soon(); // a screen not opened before
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void keepAnswers(client).catch(() => undefined);
  });
}
