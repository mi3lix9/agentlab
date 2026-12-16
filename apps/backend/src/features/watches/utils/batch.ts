// PRs started together (decision 22) share one plan sheet and one signed Allow over the union of the connectors their
// checks read. Each keeps its own watch and its own machine; this only reads where the members stand. A PR whose
// exploration failed, found nothing to follow or waits on a sign-in is left out of the sheet without holding the
// others, and joins a later ask when it gets to its own confirm.
import { planSeen, batchSeen, type PlanShown } from './spec.ts';
import * as store from './store.ts';

export interface Standing {
  // the members whose plan waits on the Allow, oldest first
  pending: store.WatchRow[];
  // the members still being explored or looked over: the sheet is not complete until they are through
  waiting: store.WatchRow[];
  // the members held on something else (an error, nothing to see, a sign-in), with their words: left out of the Allow
  left: { watch: store.WatchRow; why: string }[];
  // what the Allow is signed with: the hash of the pending plans together
  seen: string;
  // the sheet can be allowed: something waits on it and nothing is still being looked into
  ready: boolean;
}

const isPending = (w: store.WatchRow) => w.state === 'needs_you' && w.context.need?.kind === 'confirm';

const whyLeft = (w: store.WatchRow): string => {
  const need = w.context.need;
  if (!need) return '';
  if (need.kind === 'no_signal') return 'nothing it could follow in production';
  if (need.kind === 'signin' || need.kind === 'connect') return `needs ${need.server || 'a connector'} signed in`;
  return need.detail || 'its exploration failed';
};

// Where a batch stands, over the members of the watch's own batch (a watch started alone is a batch of itself).
export function standing(s: store.Store, w: store.WatchRow): Standing {
  const members = store.batchOf(s, w);
  const pending = members.filter(isPending);
  const waiting = members.filter((m) => m.state === 'mapping' || m.state === 'validating');
  const left = members
    .filter((m) => m.state === 'needs_you' && !isPending(m))
    .map((m) => ({ watch: m, why: whyLeft(m) }));
  return {
    pending,
    waiting,
    left,
    seen: batchSeen(pending.map(store.planOf)),
    ready: pending.length > 0 && waiting.length === 0,
  };
}

// What an Allow of this watch's confirm is signed with: its own plan alone, a batch member's the batch's pending plans.
export function seenFor(s: store.Store, w: store.WatchRow): string {
  return w.batch ? standing(s, w).seen : planSeen(w.repo, w.plan.reads, w.asks, w.plan.tools);
}

// Every connector the pending plans read, once each, sorted: the union the one Allow covers.
export const unionOf = (plans: PlanShown[]): string[] => [...new Set(plans.flatMap((p) => p.reads))].sort();
