import type { HubEvent } from '@agentlab/core/hub';
import type { QueryClient } from '@tanstack/react-query';
import { seenBuild } from '@/shared/utils/newVersion';

// While the hub's change stream is open the pages poll only as a safety net; without it, at their own pace.
const SAFETY_MS = 60_000;
let open = false;

/** A query's refetch interval: `ms` when polling is all there is, the safety net while live updates arrive. */
export const every = (ms: number) => () => (open ? Math.max(ms, SAFETY_MS) : ms);

/** Which queries each changed screen (hub screens.changes, or `docket:<topic>` from Docket's changes feed) stands for:
 * a Docket topic refetches every Docket page shown, each asking with its version (a 304 while its own is the same),
 * except the person's inbox, which changes alone. What waits on a person (notices, runs, issues, calls to their agents)
 * is a Needs-you row, so those topics, and a reset, refetch Home and the menu's count too. */
const NEEDS_TOPICS = new Set(['inbox', 'run', 'issue', 'jobs', 'agent', 'board']);

export function keysFor(changed: string): unknown[][] {
  const [screen, name] = changed.split(':');
  if (screen === 'docket' && (!name || NEEDS_TOPICS.has(name))) {
    const rows = [['overview'], ['nav']];
    return name === 'inbox' ? [['docket', 'inbox'], ...rows] : [['docket'], ...rows];
  }
  if (screen === 'companion' && name)
    return [
      ['companion', name],
      ['companion-cases', name],
      ['companion-tasks', name],
      ['companion-task', name],
    ];
  if (screen === 'overview') return [['overview'], ['activity'], ['agents'], ['agent']];
  return [[screen]];
}

/** Listens to /api/events while the tab is visible and refetches only what changed; a hidden tab closes the stream
 * (and its polling pauses), and coming back refetches what is shown. Without the stream the queries poll. */
export function startLive(qc: QueryClient) {
  // the installed app's icon counts what needs you, the menu's one number
  qc.getQueryCache().subscribe((e) => {
    const q = e.query as { queryKey: readonly unknown[]; state: { data?: { attention?: number } } };
    const n = q.queryKey[0] === 'nav' ? q.state.data?.attention : undefined;
    if (n === undefined || !('setAppBadge' in navigator)) return;
    void (n ? navigator.setAppBadge(n) : navigator.clearAppBadge()).catch(() => undefined);
  });
  if (typeof EventSource === 'undefined') return;
  let source: EventSource | null = null;
  const connect = () => {
    source = new EventSource('/api/events');
    source.addEventListener('open', () => {
      open = true;
    });
    source.addEventListener('error', () => {
      open = false; // the browser retries on its own; the queries poll meanwhile
    });
    source.addEventListener('message', (e: MessageEvent<string>) => {
      const { changed, build } = JSON.parse(e.data) as HubEvent;
      seenBuild(build);
      for (const key of changed.flatMap(keysFor)) void qc.invalidateQueries({ queryKey: key });
    });
  };
  const visible = () => {
    if (document.visibilityState === 'hidden') {
      source?.close();
      source = null;
      open = false;
    } else if (!source) {
      connect();
      void qc.invalidateQueries({ type: 'active' });
    }
  };
  document.addEventListener('visibilitychange', visible);
  if (document.visibilityState !== 'hidden') connect();
}
