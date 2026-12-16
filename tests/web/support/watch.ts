import type { AgentWatch as Watch } from '@agentlab/core/hub-agents';
import type { WatchState } from '@agentlab/core/watch';

/** The clock the watch fixtures are made against (epoch ms). */
export const NOW = 1_800_000_000_000;

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;

/** A watch of acme/shop#7 in `state`, as the hub serves it, with `extra` laid over it. */
export function watch(state: WatchState, extra: Partial<Watch> = {}): Watch {
  return {
    id: state,
    repo: 'acme/shop',
    number: 7,
    title: 'A change',
    url: '',
    by: '',
    batch: null,
    app: '',
    state,
    need: null,
    hours: 4,
    created: NOW,
    pr: { openedAt: NOW - 2 * HOUR, mergedAt: 0, review: 'pending', checks: 'pending' },
    releasedAt: 0,
    endsAt: NOW + HOUR,
    limitUntil: 0,
    rollbackAt: 0,
    why: '',
    thread: '',
    link: '',
    models: { explore: '', look: '' },
    release: '',
    plan: { reads: [], tools: {}, watchFor: [] },
    asks: [],
    seen: '',
    claims: [],
    verdict: '',
    hits: [],
    checks: { thread: '', link: '', model: '', last: 0, count: 0, missed: 0, note: '', every: 0, runs: [] },
    signins: [],
    next: { check: null, release: null },
    budget: { wakes: 0 },
    noSignal: [],
    summary: '',
    log: [],
    ...extra,
  };
}
