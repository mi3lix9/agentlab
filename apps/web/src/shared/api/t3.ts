import { useQuery } from '@tanstack/react-query';
import { useCallback } from 'react';
import { deviceOf, opening, type T3Agent, threadOf } from '@/shared/utils/t3';
import { api } from './client';
import { embedded, tellParent } from './embed';

/* Opens a T3 link from a click (lib/t3 says how). The app is tried by navigating to its link: if the page is still
 * visible and focused WAIT_MS later, the app didn't open (iPhone Safari says it can't open the page, a computer does
 * nothing), so this goes to the web instead and skips the app here for a week. Each step navigates, never opens a
 * window outside the click, so no pop-up blocker stops it. */

export const WAIT_MS = 1600;
export const FAILED = 'agentlab.t3app.failed'; // when the app last didn't open in this browser
const WEEK = 7 * 24 * 3600 * 1000;

// where the browser goes (tests watch these)
export const go = {
  here(href: string) {
    window.location.assign(href);
  },
  app(href: string) {
    window.location.href = href;
  },
  tab(href: string): boolean {
    const tab = window.open(href, '_blank');
    if (tab) tab.opener = null;
    return !!tab;
  },
};

export const useT3Apps = () => useQuery({ queryKey: ['t3-apps'], queryFn: api.t3Apps, staleTime: 60_000 });

function failedLately(): boolean {
  try {
    return Date.now() - Number(localStorage.getItem(FAILED) ?? 0) < WEEK;
  } catch {
    return false;
  }
}

function rememberFailed(): void {
  try {
    localStorage.setItem(FAILED, String(Date.now()));
  } catch {
    // private mode: the app is tried again next time
  }
}

// The web in a new tab when the browser allows one from this click, else here.
function toWeb(href: string): void {
  if (!go.tab(href)) go.here(href);
}

function tryApp(app: string, web: string): void {
  let left = false;
  const away = () => {
    if (document.visibilityState === 'hidden') left = true;
  };
  const gone = () => {
    left = true;
  };
  document.addEventListener('visibilitychange', away);
  window.addEventListener('pagehide', gone);
  go.app(app);
  window.setTimeout(() => {
    document.removeEventListener('visibilitychange', away);
    window.removeEventListener('pagehide', gone);
    if (left || document.visibilityState !== 'visible' || !document.hasFocus()) return;
    rememberFailed();
    go.here(web);
  }, WAIT_MS);
}

export function openT3(href: string, agents: readonly T3Agent[] | undefined): void {
  const thread = threadOf(href);
  if (embedded() && thread) {
    // in the T3 desktop's frame the chat opens there, not in another app or tab
    tellParent({ source: 'agentlab', type: 'open-thread', ...thread });
    return;
  }
  const o = opening(href, agents, deviceOf(navigator.userAgent, navigator.maxTouchPoints), failedLately());
  if ('app' in o) tryApp(o.app, o.web);
  else if ('web' in o) toWeb(o.web);
  else if (o.href.startsWith('t3code:')) go.app(o.href);
  else toWeb(o.href);
}

/** `openT3(href)`: the click handler that opens a T3 chat link (or the hub's /api/agents/<id>/t3 route). */
export function useOpenT3(): (href: string) => () => void {
  const agents = useT3Apps().data?.agents;
  return useCallback(
    (href: string) => () => {
      openT3(href, agents);
    },
    [agents],
  );
}
