// The companion's persisted state: tasks keyed by their chat thread (keyOf), polls, drafts... Each task is a row of
// companion.db's tasks table (its record, and its card for the hub), its ledger items and review rows of their own;
// the rest one JSON document per key in the store. The transports of old kept their own rows there (Telegram tg:*),
// which this leaves alone.
import { createHash } from 'node:crypto';
import type { Phase } from '@agentlab/core/companion-model';
import type { JobLink } from '@agentlab/core/jobs';
import { clip } from '@agentlab/core/text-rules';
import { itemFromRow, ledgerRow, type LineRow } from '@agentlab/platform/companion';
import { fingerprint, isRecord } from '@agentlab/platform/utils/json';
import { MINUTE_MS, stamp } from '@agentlab/platform/utils/time';
import { useService } from '@/core/companion-runtime.ts';
import { reviewFromRow, reviewRow, type Review, type ReviewInsert } from '@/features/reviews/index.ts';
import type { ItemWrite, StoredTask, TasksBatch } from '@/features/tasks/repository.ts';
import { TasksService } from '@/features/tasks/service.ts';
import type { CardRow } from '@/features/tasks/schema.ts';
import { itemInsert } from './columns.ts';
import { FOLLOW_FOR_MS, idle, settled, type Watched } from './follow.ts';
import { COMP } from './host.ts';
import { State, Task, type Line, type Route } from './shapes.ts';

// a review's start retries the Python companion counted itself (the review job's attempts now)
const RETIRED_ENTRY_FIELDS = new Set(['tries', 'retry_at']);
const TRANSPORT_ROWS = ['tg:', 'wa:'];
// rows the first start's migration reads and removes (migrate.ts), not state
const MIGRATED_ROWS = new Set(['review_queue']);
// What was last written is kept as fingerprints of its JSON, not the text: every task's parts would otherwise live in
// memory twice, and the tasks only grow.
const written = new Map<string, bigint>(); // store key -> fingerprint last written
// each followed task's parts as last written: record:<key>, card:<key>, review:<key>, and its items' row ids
const writtenTasks = new Map<string, bigint>();
const writtenItems = new Map<string, Map<string, bigint>>(); // task key -> {item row id: fingerprint last written}

// A task saved before a field was always set reads with newTask's defaults for it.
function filled(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const t: Record<string, unknown> = { ...raw };
  if (t['model'] === 'fast') t['model'] = 'standard'; // a chat started on the retired fast model hands on alike
  const start = typeof t['start'] === 'string' ? t['start'] : stamp(0);
  const defaults: Record<string, unknown> = {
    title: '',
    outbox: '',
    line: null,
    start,
    burst_start: start,
    seen: start,
    step_from: start,
    asked: [],
    prs: [],
    workers_said: 0,
    last_status: '',
    last_status_at: 0,
    quiet_since: 0,
    options: {},
  };
  for (const [k, v] of Object.entries(defaults)) if (!(k in t)) t[k] = v;
  if (!('trigger_ts' in t) && typeof t['thread_ts'] === 'string') t['trigger_ts'] = t['thread_ts'];
  return t;
}

function withoutRetiredEntryFields(batch: unknown): unknown {
  if (!isRecord(batch) || !Array.isArray(batch['prs'])) return batch;
  const prs = batch['prs'].map((e: unknown) =>
    isRecord(e) ? Object.fromEntries(Object.entries(e).filter(([f]) => !RETIRED_ENTRY_FIELDS.has(f))) : e,
  );
  return { ...batch, prs };
}

// Vacation mode's `editing` (a reply the owner was writing, sent verbatim) and `needs` (the lines for Needs you, now read from
// each conversation's own state) are gone, and so are `digests` (the latest digests, now their rows in the messages table):
// a saved one is dropped.
const RETIRED_VACATION_FIELDS = new Set(['editing', 'needs', 'digests']);
function withoutRetiredVacationFields(vacation: unknown): unknown {
  if (!isRecord(vacation)) return vacation;
  return Object.fromEntries(Object.entries(vacation).filter(([f]) => !RETIRED_VACATION_FIELDS.has(f)));
}

// The store's rows: everything but the tasks.
function rows(s: State): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s)) if (k !== 'tasks' && v !== undefined) out[k] = v;
  return out;
}

// A task as its rows: the record (all but its ledger and review), its ledger items, its review.
function parts(k: string, t: Record<string, unknown>): [Record<string, unknown>, ItemWrite[], ReviewInsert | null] {
  const { items, review, ...record } = t;
  const ledger = (Array.isArray(items) ? items : [])
    .map((i: unknown) => (isRecord(i) ? ledgerRow(k, i) : undefined))
    .filter((i) => i !== undefined)
    .map((i) => {
      const [row, msgs] = itemInsert(i);
      return { row, msgs };
    });
  return [record, ledger, isRecord(review) ? reviewRow(k, review) : null];
}

// What the hub shows of a task beyond its record (publish.card), and the phase it shows (the record's, else the one its
// state works out): made once publish.ts is loaded and written with the task when it changes.
export type Shown = CardRow & { phase: Phase };
let cardOf: ((k: string, t: Task) => Shown) | undefined;
export function showWith(card: (k: string, t: Task) => Shown): void {
  cardOf = card;
}

// The changes of task `k` since it was last written, added to `batch`; when anything of it changed and there is a
// `card` to make, its card's too. Whether anything changed.
function changes(k: string, t: Record<string, unknown>, card: (() => Shown) | null, batch: TasksBatch): boolean {
  const [record, ledger, review] = parts(k, t);
  const recordPrint = fingerprint(record);
  const before = writtenItems.get(k) ?? new Map<string, bigint>();
  const now = new Map(ledger.map((i) => [i.row.id, fingerprint(i)]));
  const items = ledger.filter((i) => before.get(i.row.id) !== now.get(i.row.id));
  const goneItems = [...before.keys()].filter((id) => !now.has(id));
  const reviewPrint = review ? fingerprint(review) : undefined;
  const reviewChanged = writtenTasks.get(`review:${k}`) !== reviewPrint;
  const recordChanged = writtenTasks.get(`record:${k}`) !== recordPrint;
  if (!recordChanged && !items.length && !goneItems.length && !reviewChanged) return false;
  const { phase, ...shown } = card ? card() : { phase: undefined };
  const row = 'id' in shown ? shown : null;
  const cardPrint = row ? fingerprint(row) : undefined;
  if (recordChanged || (cardPrint !== undefined && writtenTasks.get(`card:${k}`) !== cardPrint)) {
    batch.tasks.push({
      id: k,
      record,
      createdMs: Date.parse(String(record['start'])) || 0,
      card: row,
      ...(phase ? { phase } : {}),
    });
    writtenTasks.set(`record:${k}`, recordPrint);
    if (cardPrint !== undefined) writtenTasks.set(`card:${k}`, cardPrint);
  }
  batch.items.push(...items);
  batch.goneItems.push(...goneItems);
  writtenItems.set(k, now);
  if (!reviewChanged) return true;
  if (review) batch.reviews.push(review);
  else batch.goneReviews.push(k);
  if (reviewPrint === undefined) writtenTasks.delete(`review:${k}`);
  else writtenTasks.set(`review:${k}`, reviewPrint);
  return true;
}

function forget(k: string): void {
  for (const part of ['record', 'card', 'review']) writtenTasks.delete(`${part}:${k}`);
  writtenItems.delete(k);
}

const noChanges = (): TasksBatch => ({ tasks: [], gone: [], items: [], goneItems: [], reviews: [], goneReviews: [] });

// The tasks' cards as the hub shows them, those that changed written (the publish beat: what a card shows changes
// with more than its task, a poll or a person's name).
export function writeCards(cards: readonly CardRow[]): void {
  const changed = cards.filter(
    (c) => writtenTasks.has(`record:${c.id}`) && writtenTasks.get(`card:${c.id}`) !== fingerprint(c),
  );
  if (!changed.length) return;
  useService(TasksService, (r) => r.cards(changed));
  for (const c of changed) writtenTasks.set(`card:${c.id}`, fingerprint(c));
}

const writtenLines = new Map<string, bigint>(); // thread line row id -> fingerprint last written

// The thread lines of the cases, those that changed written. `whole`: these are that task's whole conversation, so its
// other stored lines are gone and removed.
export function writeLines(rows: readonly LineRow[], whole?: string): void {
  const changed = rows.filter((r) => writtenLines.get(r.id) !== fingerprint(r));
  const keep = whole === undefined ? undefined : { task: whole, keep: rows.map((r) => r.id) };
  if (!changed.length && !keep) return;
  const stale = useService(TasksService, (r) => r.lines(changed, keep));
  for (const r of changed) writtenLines.set(r.id, fingerprint(r));
  for (const id of stale) writtenLines.delete(id);
}

// A stored task as the record State reads: the record with its ledger and review.
function recordOfStored(s: StoredTask): Record<string, unknown> {
  const t: Record<string, unknown> = { ...s.record };
  if (s.items.length) t['items'] = s.items.map(itemFromRow);
  if (s.review) t['review'] = reviewFromRow(s.review);
  return t;
}

// The stored records, checked against State: one that doesn't fit stops the companion here.
export function load(): State {
  const mine = Object.entries(COMP.storeAll()).filter(
    ([k]) => !TRANSPORT_ROWS.some((p) => k.startsWith(p)) && !MIGRATED_ROWS.has(k),
  );
  const raw: Record<string, unknown> = { refused: [], drafts: {}, polls: {} };
  for (const [k, v] of mine) {
    raw[k] =
      k === 'review_batch' ? withoutRetiredEntryFields(v) : k === 'vacation' ? withoutRetiredVacationFields(v) : v;
  }
  // only the tasks something watches or waits on: a settled one is read from the store when it is asked for (taskOf)
  const at = Date.now();
  const kept = useService(TasksService, (r) => r.listing)
    .filter((l) => l.openItems || !idle(filled(l.record) as Watched, at))
    .map((l) => l.id);
  const stored: Record<string, Record<string, unknown>> = {};
  for (const s of useService(TasksService, (r) => r.stored(kept))) stored[s.id] = recordOfStored(s);
  raw['tasks'] = Object.fromEntries(Object.entries(stored).map(([k, t]) => [k, filled(t)]));
  const s = State.parse(raw);
  written.clear();
  writtenTasks.clear();
  writtenItems.clear();
  writtenLines.clear();
  for (const [k, v] of mine) written.set(k, fingerprint(v));
  for (const [k, t] of Object.entries(stored)) changes(k, t, null, noChanges());
  return s;
}

let loaded: State | undefined;
const live = (): State => (loaded ??= load());

// The state, read from the store when first used: loading the feature (the hub reads its tables) opens nothing.
export const state: State = new Proxy({} as State, {
  get: (_, key) => Reflect.get(live(), key) as unknown,
  set: (_, key, value) => Reflect.set(live(), key, value),
  has: (_, key) => Reflect.has(live(), key),
  deleteProperty: (_, key) => Reflect.deleteProperty(live(), key),
  ownKeys: () => Reflect.ownKeys(live()),
  getOwnPropertyDescriptor: (_, key) => Reflect.getOwnPropertyDescriptor(live(), key),
});

// A job about task `k`, said in its titles: the task's title in quotes, or "a chat" before it has one.
export function taskName(k: string): string {
  const title = taskOf(k)?.title.trim();
  return title ? `“${clip(title, 60)}”` : 'a chat';
}

// The task's T3 chat, as a job's link (the hub makes it a link into the agent's T3).
export function taskChat(k: string | undefined): JobLink | undefined {
  const thread = k ? taskOf(k)?.thread : undefined;
  return thread ? { label: 'T3 chat', thread } : undefined;
}

// Read the store again (a test's restart; the migration after it rewrote rows).
export function reload(): State {
  loaded = load();
  calm.clear();
  return loaded;
}

// --- tasks not in memory ----------------------------------------------------------------------------------------------
// state.tasks holds the tasks something watches or waits on (follow.ts). A settled one is read from the store when
// asked for and kept in memory while it is, then dropped once nothing has asked for it for HOT_GRACE_MS.

const HOT_GRACE_MS = 30 * MINUTE_MS;
const calm = new Map<string, number>(); // task key -> when it was last asked for, or last seen not settled

let restoreOf: ((task: Task) => void) | undefined;
// How a task read from the store is made ready (its machine restored): set by the entry, as showWith is.
export function restoreWith(restore: (task: Task) => void): void {
  restoreOf = restore;
}

// Whether a task was written and has since been deleted in memory (its row goes with the next save).
const deleted = (k: string): boolean => writtenTasks.has(`record:${k}`) && !(k in state.tasks);

// These tasks read from the store and put in memory.
function hydrate(ids: readonly string[]): Task[] {
  const at = Date.now();
  return useService(TasksService, (r) => r.stored(ids)).map((s) => {
    const t = recordOfStored(s);
    const task = Task.parse(filled(t));
    state.tasks[s.id] = task;
    changes(s.id, t, null, noChanges());
    restoreOf?.(task);
    calm.set(s.id, at);
    return task;
  });
}

// Copies of these tasks as the store holds them, for reading only: a change to one is not kept.
function readOnly(ids: readonly string[]): Task[] {
  return useService(TasksService, (r) => r.stored(ids)).map((s) => Task.parse(filled(recordOfStored(s))));
}

// The task kept under key `k`: in memory, else read from the store.
export function taskOf(k: string): Task | undefined {
  const here = state.tasks[k];
  if (here) {
    calm.set(k, Date.now());
    return here;
  }
  return k && !deleted(k) ? hydrate([k])[0] : undefined;
}

// Every task of a chat thread, in memory or in the store.
export function tasksIn(channel: string, threadTs: string): Task[] {
  const here = Object.values(state.tasks).filter((t) => t.channel === channel && t.thread_ts === threadTs);
  const away = useService(TasksService, (r) => r.inThread(channel, threadTs)).filter(
    (id) => !(id in state.tasks) && !deleted(id),
  );
  return [...here, ...hydrate(away)];
}

// Every task with a message posted at this place of a chat, in memory or in the store.
export function tasksWithMessage(channel: string, ts: string): Task[] {
  const here = Object.values(state.tasks).filter((t) =>
    t.items?.some((i) => i.msgs?.some(([c, m]) => c === channel && m === ts)),
  );
  const away = useService(TasksService, (r) => r.withMessage(channel, ts)).filter(
    (id) => !(id in state.tasks) && !deleted(id),
  );
  return [...here, ...hydrate(away)];
}

// The tasks that started since `sinceMs` (and others in memory), the settled ones as copies to read only: kept apart, a
// window that reaches back past FOLLOW_FOR_MS asks the store.
export function tasksSince(sinceMs: number): Task[] {
  const here = Object.values(state.tasks);
  if (sinceMs >= Date.now() - FOLLOW_FOR_MS) return here;
  const away = useService(TasksService, (r) => r.startedSince(stamp(sinceMs))).filter(
    (id) => !(id in state.tasks) && !deleted(id),
  );
  return [...here, ...readOnly(away)];
}

// The newest review task of each of these pull requests, in memory or in the store: [key, task] by the PR's id.
export function newestReviews(prIds: readonly string[]): Map<string, [string, Task]> {
  const want = new Set(prIds);
  const newest = new Map<string, { key: string; start: string }>();
  const see = (key: string, pr: string, start: string): void => {
    const had = newest.get(pr);
    if (want.has(pr) && (!had || start > had.start)) newest.set(pr, { key, start });
  };
  for (const [k, t] of Object.entries(state.tasks)) see(k, reviewOf(t).id ?? '', t.start);
  for (const r of useService(TasksService, (s) => s.reviewsOf(prIds))) {
    if (!(r.id in state.tasks) && !deleted(r.id)) see(r.id, r.pr, r.start);
  }
  const found = new Map<string, [string, Task]>();
  for (const [pr, { key }] of newest) {
    const task = taskOf(key);
    if (task) found.set(pr, [key, task]);
  }
  return found;
}

// The newest review task of this pull request that posted its review, in memory or in the store.
export function lastPublished(prId: string): [string, Task] | [null, null] {
  const starts = new Map<string, string>();
  for (const [k, t] of Object.entries(state.tasks)) if (reviewOf(t).id === prId) starts.set(k, t.start);
  for (const r of useService(TasksService, (s) => s.reviewsOf([prId]))) {
    if (!(r.id in state.tasks) && !deleted(r.id)) starts.set(r.id, r.start);
  }
  for (const [k] of [...starts].sort(([, a], [, b]) => (a < b ? 1 : -1))) {
    const task = taskOf(k);
    if (task && reviewOf(task).published) return [k, task];
  }
  return [null, null];
}

// Drop the settled tasks nothing has asked for lately; one changed by this save is never dropped.
function evict(at: number, changed: ReadonlySet<string>): void {
  for (const [k, t] of Object.entries(state.tasks)) {
    if (changed.has(k) || !settled(t, at)) {
      calm.set(k, at);
      continue;
    }
    const since = calm.get(k) ?? at;
    calm.set(k, since);
    if (at - since < HOT_GRACE_MS) continue;
    forget(k);
    delete state.tasks[k];
    calm.delete(k);
  }
}

export function save(): void {
  const batch = noChanges();
  const show = cardOf;
  const taskChanges = new Set<string>();
  for (const [k, t] of Object.entries(state.tasks)) {
    if (changes(k, t, show ? () => show(k, t) : null, batch)) taskChanges.add(k);
  }
  const keys = new Set(
    [...writtenTasks.keys()].filter((p) => p.startsWith('record:')).map((p) => p.slice('record:'.length)),
  );
  batch.gone = [...keys].filter((k) => !(k in state.tasks));
  for (const k of batch.gone) forget(k);
  const some = Object.values(batch).some((list: readonly unknown[]) => list.length > 0);
  if (some) useService(TasksService, (r) => r.save(batch));
  const all = rows(state);
  const changed: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(all)) {
    const print = fingerprint(v);
    if (written.get(k) !== print) {
      changed[k] = v;
      written.set(k, print);
    }
  }
  const gone = [...written.keys()].filter((k) => !(k in all));
  COMP.storePut(changed);
  if (gone.length) COMP.storeDelete(gone);
  for (const k of gone) written.delete(k);
  evict(Date.now(), taskChanges);
}

export function key(channel: string, threadTs: string): string {
  return `${channel}:${threadTs}`;
}

// A new task's outbox folder: a short stable hash of its conversation, so no phone number or id is in the path the agent
// reads. A task already open keeps the folder it was told (task.outbox), whatever it was named then.
export function outboxFolderFor(channel: string, threadTs: string): string {
  return `t-${createHash('sha256').update(`${channel}\n${threadTs}`).digest('hex').slice(0, 12)}`;
}

// The task's key in state.tasks: its thread's, unless it shares the thread (reviews of one batch).
export function keyOf(task: Task): string {
  return task.key || key(task.channel, task.thread_ts);
}

export function reviewOf(task: Task): Review {
  return task.review ?? {};
}

export function newTask(
  channel: string,
  threadTs: string,
  thread: string,
  title: string,
  outbox: string,
  triggerTs: string,
  line: Line | null,
  route: Route,
  extra: Partial<Task> = {},
): Task {
  const now = stamp();
  const t: Task = {
    thread,
    title,
    route,
    channel,
    thread_ts: threadTs,
    outbox,
    trigger_ts: triggerTs,
    line,
    start: now,
    burst_start: now,
    seen: now,
    step_from: now,
    asked: [],
    prs: [],
    workers_said: 0,
    last_status: '',
    last_status_at: 0,
    quiet_since: 0,
    options: {},
    ...extra,
  };
  state.tasks[keyOf(t)] = Task.parse(t);
  const kept = state.tasks[keyOf(t)];
  save();
  if (!kept) throw new Error('the task was not kept');
  return kept;
}

// The task in a thread: the one keyed by it, or one that moved there (a guest mention continued in private keeps the key
// of its guest conversation).
export function taskIn(channel: string, threadTs: string): Task | undefined {
  return (
    taskOf(key(channel, threadTs)) ??
    Object.values(state.tasks).find((t) => t.moved && t.channel === channel && t.thread_ts === threadTs)
  );
}
