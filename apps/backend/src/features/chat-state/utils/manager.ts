// The one place a T3 chat of the companion is opened, tied to the record that owns it, and settled or made active. The
// owners (tasks, reviews, drafts) register what state their record wants (rule.ts) and say when it changed; the manager
// applies it, once, only when no turn is running, and records each change on the owner as a trace step. A reconcile job
// (reconcile) fixes what a missed event or a restart left behind, and respects the owner: a chat they settled, unsettled
// or pinned by hand stays as they left it until its record changes again.
import type { Effect } from 'effect';
import { COMP, log } from '@/core/companion-config.ts';
import { useService } from '@/core/companion-runtime.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import type { ChatStates } from '@/features/chat-state/repository.ts';
import type { ChatStateRow, Kept, OwnerType } from '@/features/chat-state/schema.ts';
import { ChatStateService } from '@/features/chat-state/service.ts';
import type { ChatWant, Want } from './rule.ts';

export interface Owner {
  type: OwnerType;
  key: string;
}

// What a record wants now; undefined while it has no record (yet, or any more).
export type Resolver = (key: string) => Want | undefined;

// How a change came about, for the trace.
export type By = 'phase change' | 'reconcile' | 'catch-up';

const resolvers = new Map<OwnerType, Resolver>();

// The owners say what their records want, once at start.
export function register(type: OwnerType, resolve: Resolver): void {
  resolvers.set(type, resolve);
}

// The chats of the records that were there before the manager: the first run (catch-up) tracks them.
export interface Tracked {
  thread: string;
  owner: Owner;
}
const sources: (() => Tracked[])[] = [];

export function catchUpFrom(source: () => Tracked[]): void {
  sources.push(source);
}

const DAY_MS = 24 * 60 * 60 * 1000;
const RECONCILE_LOOKS = 200; // chats one reconcile pass looks at
const STATES_PER_READ = 500; // what one bridge read of chat states takes
const CATCH_UP = 'chat-state-catch-up'; // the one-time step's mark in companion.db's meta table
// a chat settled this recently, and one without a wish or refused that was last looked at before it, is looked at again by
// the reconcile pass
export const SETTLED_FOR_MS = DAY_MS;

const stored = <A>(use: (s: ChatStates) => Effect.Effect<A>): A => useService(ChatStateService, use);

// Tie a T3 chat to the record that owns it. A chat opened before its record has its key is tied to a provisional one, and
// tied again to the real one here; tying it to the owner it has already changes nothing.
export function track(thread: string, owner: Owner, state: Kept = 'active'): void {
  const row = stored((s) => s.get(thread));
  if (row?.ownerType === owner.type && row.ownerKey === owner.key) return;
  const at = Date.now();
  stored((s) =>
    s.put({
      threadId: thread,
      ownerType: owner.type,
      ownerKey: owner.key,
      state: row?.state ?? state,
      stateMs: row?.stateMs ?? at,
      sig: resolvers.get(owner.type)?.(owner.key)?.sig ?? '',
      ownerLeft: false,
      checkedMs: row?.checkedMs ?? 0,
      createdMs: row?.createdMs ?? at,
    }),
  );
}

// Open a chat in T3 for `owner` (t3.startThread's arguments and answer): the chat and the record are tied together here,
// so no chat is left without an owner.
export async function open(owner: Owner, ...args: Parameters<typeof t3.startThread>) {
  const started = await t3.startThread(...args);
  if (started[0]) track(started[0], owner);
  return started;
}

const queued = new Map<string, Promise<unknown>>();

// One look at a chat at a time: a phase change and the reconcile pass never both settle it.
async function inOrder(thread: string, work: (waited: boolean) => Promise<void>): Promise<void> {
  const waited = queued.has(thread);
  const mine = (queued.get(thread) ?? Promise.resolve()).catch(() => undefined).then(() => work(waited));
  const tail = mine.catch(() => undefined);
  queued.set(thread, tail);
  try {
    await mine;
  } finally {
    if (queued.get(thread) === tail) queued.delete(thread);
  }
}

// Whether T3 shows the chat idle: now, or within the wait T3's own read of a stopped chat takes.
async function idle(thread: string, wait: boolean): Promise<boolean> {
  if (!(await t3.hasOpenRun(thread))) return true;
  return wait ? t3.settles(thread) : false;
}

function remember(row: ChatStateRow, change: Partial<ChatStateRow>): void {
  stored((s) => s.put({ ...row, ...change }));
}

function recorded(row: ChatStateRow, want: Want, by: By): void {
  COMP.event('trace', want.state === 'settled' ? 'Chat settled' : 'Chat made active', {
    task: row.ownerKey,
    to: 'system',
    detail: JSON.stringify({ step: 'chat', outcome: want.why, data: { thread: row.threadId, by } }),
  });
}

// The state the chat should be in now: what the owner's record wants, unless the owner (or T3's own unsettle on a message)
// put it elsewhere. `wait`: hold for T3 to show an idle chat (a phase change: its turn just ended).
async function look(thread: string, st: t3.ChatState | undefined, by: By, wait: boolean): Promise<void> {
  try {
    await decide(thread, st, by, wait);
  } finally {
    stored((s) => s.checked(thread, Date.now())); // whatever it did: the reconcile pass takes the longest unchecked next
  }
}

// A chat the manager has not found a state of: never looked at, without a wish of its record, or refused.
const unseen = (row: ChatStateRow) => row.state === '' || row.state === 'ownerless' || row.state === 'refused';

async function decide(thread: string, st: t3.ChatState | undefined, by: By, wait: boolean): Promise<void> {
  const row = stored((s) => s.get(thread));
  if (!row || row.state === 'closed') return;
  // a refused chat is tried again once a day: the agent may be upgraded since
  if (row.state === 'refused' && Date.now() - row.checkedMs < SETTLED_FOR_MS) return;
  const want = resolvers.get(row.ownerType)?.(row.ownerKey);
  if (!want) {
    // looked at again once a day, or when its record changes; what it was found in is found again then
    if (row.state !== 'ownerless' && row.state !== 'refused') remember(row, { state: 'ownerless' });
    return;
  }
  if (!st || st.closed) {
    remember(row, { state: 'closed' }); // gone from T3, or archived: never touched again
    return;
  }
  const current: ChatWant = st.settled ? 'settled' : 'active';
  if (row.ownerLeft && row.sig === want.sig) return;
  if (current === want.state) {
    if (row.state !== current || row.sig !== want.sig || row.ownerLeft)
      remember(row, { state: current, sig: want.sig, stateMs: Date.now(), ownerLeft: false });
    return;
  }
  if (want.state === 'settled' && (st.pinned || st.snoozed)) return;
  // a chat the manager never looked at is settled when finished, never woken: it may have been settled by hand long ago
  if (unseen(row) && want.state === 'active') {
    remember(row, { state: current, sig: want.sig, stateMs: Date.now() });
    return;
  }
  // the state the manager left it in is not the one T3 shows, and nothing ran since: the owner did it, and it stays
  if (!unseen(row) && row.state !== current && row.sig === want.sig && st.lastRunAt <= row.stateMs) {
    remember(row, { ownerLeft: true });
    return;
  }
  if (!(await idle(thread, wait))) return;
  // the wait for an idle chat may have been long: a record that moved on meanwhile is the next phase change's to follow
  const now = resolvers.get(row.ownerType)?.(row.ownerKey);
  if (now?.sig !== want.sig || now.state !== want.state) return;
  const res = want.state === 'settled' ? await t3.settle(thread) : await t3.unsettle(thread);
  if (!res.ok) {
    if (res.refused) {
      remember(row, { state: 'refused' });
      log.info('chat state: the agent does not let this companion settle', thread);
    } else if (await t3.agentUp())
      log.warn('chat state:', thread, 'could not be made', want.state, 'in T3:', res.error);
    return;
  }
  remember(row, { state: want.state, sig: want.sig, stateMs: Date.now(), ownerLeft: false });
  recorded(row, want, by);
}

// Look at these chats: their states read together, each chat settled or made active in turn.
async function lookAt(threads: readonly string[], by: By, wait: boolean): Promise<void> {
  for (let from = 0; from < threads.length; from += STATES_PER_READ) {
    const some = threads.slice(from, from + STATES_PER_READ);
    const states = await t3.states(some);
    for (const thread of some) {
      try {
        // a look that queued behind another reads the chat again: the one before it may have changed it
        await inOrder(thread, async (waited) =>
          look(thread, waited ? (await t3.states([thread]))[thread] : states[thread], by, wait),
        );
      } catch (error) {
        if (!(await t3.restarting(error))) log.warn('chat state:', thread, error);
      }
    }
    await new Promise((resolve) => setImmediate(resolve)); // the pass and the chat apps' events get their turn
  }
}

// The record `key` changed (its phase moved, its review ended, its draft was posted): its chats follow, now.
export async function changed(key: string): Promise<void> {
  try {
    const mine = stored((s) => s.ofOwner(key));
    if (mine.length)
      await lookAt(
        mine.map((r) => r.threadId),
        'phase change',
        true,
      );
  } catch (error) {
    if (!(await t3.restarting(error))) log.warn('chat state:', key, error);
  }
}

// The first run: the chats of the records from before the manager are tied to them, and each one finished and still
// active is settled, recorded like any other change. Once.
async function catchUp(): Promise<void> {
  if (COMP.done(CATCH_UP)) return;
  const threads: string[] = [];
  for (const source of sources) {
    for (const { thread, owner } of source()) {
      track(thread, owner, '');
      threads.push(thread);
    }
  }
  await lookAt(threads, 'catch-up', false);
  COMP.markDone(CATCH_UP);
  log.info(`chat state: caught up on ${threads.length} chats`);
}

// The reconcile job: what a missed event or a restart left (a finished chat still active) is put right, a bounded number
// of chats a run.
export async function reconcile(): Promise<void> {
  if (!(await t3.agentUp())) return;
  await catchUp();
  const open = stored((s) => s.open(Date.now() - SETTLED_FOR_MS, RECONCILE_LOOKS));
  await lookAt(
    open.map((r) => r.threadId),
    'reconcile',
    false,
  );
}
