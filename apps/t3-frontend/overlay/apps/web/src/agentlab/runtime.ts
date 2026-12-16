import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  missText,
  NAV_URL,
  needsCount,
  parseConfig,
  parseThreadLinks,
  pollDelay,
  REACH_START,
  reachAfter,
  THREAD_URL,
  type AgentlabConfig,
  type HubMiss,
  type Reach,
  type ThreadLink,
} from './bridge.logic';

export interface AgentlabState {
  config: AgentlabConfig | null | undefined; // undefined while /agentlab.json loads, null when it is missing
  reachable: boolean | null; // false only after a run of polls without an answer; null before the first answer
  needs: number | null; // the hub's Needs-you count
  error: string | null; // why the last ask got no answer (null: it did)
}

// a hub that does not answer (a tailnet that is down drops packets) has missed this poll after this
const ASK_MS = 8_000;

let state: AgentlabState = { config: undefined, reachable: null, needs: null, error: null };
let reach: Reach = REACH_START;
let loading: Promise<void> | null = null;
let asking: Promise<void> | null = null;
let users = 0;
let stop: (() => void) | null = null;
const listeners = new Set<() => void>();

function update(next: Partial<AgentlabState>): void {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

function loadConfig(): Promise<void> {
  loading ??= fetch('/agentlab.json', { cache: 'no-store' })
    .then((response) => (response.ok ? response.json() : null))
    .then(
      (json: unknown) => update({ config: parseConfig(json) }),
      () => update({ config: null }),
    );
  return loading;
}

// The frontend server's answer to a read of the hub (it asks the hub; this page asks only its own origin), or why none.
async function readHub(url: string): Promise<{ json: unknown } | { miss: HubMiss }> {
  try {
    const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(ASK_MS) });
    if (!response.ok) return { miss: { kind: 'status', status: response.status } };
    return { json: await response.json() };
  } catch (error) {
    const timeout = error instanceof DOMException && error.name === 'TimeoutError';
    return { miss: { kind: timeout ? 'timeout' : 'network' } };
  }
}

async function askHub(): Promise<void> {
  if (state.config === null) {
    loading = null; // a config that was missing is asked for again
    await loadConfig();
  }
  if (!state.config?.hub) return;
  const asked = await readHub(NAV_URL);
  const count = 'json' in asked ? needsCount(asked.json) : null;
  reach = reachAfter(reach, count !== null, Date.now());
  if (count !== null) {
    update({ reachable: true, needs: count, error: null });
    return;
  }
  update({ reachable: reach.reachable, error: missText('miss' in asked ? asked.miss : { kind: 'shape' }) });
}

// one ask at a time: focus and online arriving together are one ask
function refreshNeeds(): Promise<void> {
  asking ??= askHub().finally(() => {
    asking = null;
  });
  return asking;
}

function start(): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = true;
  // a hub that answered is asked again in a minute, one that is missing in seconds
  const poll = () => {
    clearTimeout(timer);
    void refreshNeeds().then(() => {
      clearTimeout(timer);
      if (running) timer = setTimeout(poll, pollDelay(reach));
    });
  };
  void loadConfig().then(poll);
  // back at the window or back online: ask now
  const onBack = () => {
    if (state.config !== undefined) poll();
  };
  window.addEventListener('focus', onBack);
  window.addEventListener('online', onBack);
  stop = () => {
    running = false;
    clearTimeout(timer);
    window.removeEventListener('focus', onBack);
    window.removeEventListener('online', onBack);
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (users++ === 0) start();
  return () => {
    listeners.delete(listener);
    if (--users === 0) stop?.();
  };
}

/** The hub's config, reachability and Needs-you count; the first user starts the 60 s and on-focus refresh. */
export function useAgentlabState(): AgentlabState {
  return useSyncExternalStore(subscribe, () => state);
}

/** The hub says it is reachable (its frame answered) or that its count changed. */
export function setHubSignal(signal: Partial<Pick<AgentlabState, 'needs' | 'reachable'>>): void {
  if (signal.reachable) reach = reachAfter(reach, true, Date.now());
  update(signal.reachable ? { ...signal, error: null } : signal);
}

const threadLinks = new Map<string, { at: number; links: ThreadLink[] }>();
const THREAD_TTL_MS = 60_000;

/** The Docket issue and companion task the hub knows a thread by (none while unknown or when the hub does not). */
export function useAgentlabThreadLinks(threadId: string): ThreadLink[] {
  const { config } = useAgentlabState();
  const hub = config?.hub;
  const [links, setLinks] = useState<ThreadLink[]>([]);
  useEffect(() => {
    if (!hub) return;
    const cached = threadLinks.get(`${hub}\n${threadId}`);
    if (cached && Date.now() - cached.at < THREAD_TTL_MS) {
      setLinks(cached.links);
      return;
    }
    let live = true;
    void readHub(`${THREAD_URL}?thread=${encodeURIComponent(threadId)}`).then((asked) => {
      const found = 'json' in asked ? parseThreadLinks(asked.json) : [];
      // "no such chat" is an answer; any other miss is asked again
      const answered = 'json' in asked || (asked.miss.kind === 'status' && asked.miss.status === 404);
      if (answered) threadLinks.set(`${hub}\n${threadId}`, { at: Date.now(), links: found });
      if (live) setLinks(found);
    });
    return () => {
      live = false;
    };
  }, [hub, threadId]);
  return links;
}
