// The controls every UI has on jobs, queues and schedules: cancel, pause and resume, run now, retry, dismiss. Each is
// recorded (who, when, what) beside the job, in a short capped list; nothing else here writes per job.
//
// Kept beside a queue's own keys (agentlab:<queue>:x:...):
//   audit:<id>        a job's record, the last AUDIT_KEEP entries (it expires AUDIT_TTL_MS after the last one)
//   audit             the queue's own record (pausing it, its schedules)
//   cancelled         id -> {by, at, view, data}: jobs a person cancelled; a job id there is never added again
//   paused            id -> {by, at, until}: jobs a person paused; a worker that takes one parks it until resumed
//   schedules-paused  name -> the schedule as it was, while a person has it paused
//   schedules-last    name -> its last run that ended: when, and whether it worked
import { ScheduleRun } from '@agentlab/core/jobs';
import type { AuditEntry, JobAction, JobView, ScheduleView } from '@agentlab/core/jobs';
import type { Job, JobSchedulerJson, Queue, QueueBase, RedisQueueBackend } from 'bullmq';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { DAY_MS, HOUR_MS, SECOND_MS } from '../utils/time.ts';
import { reasonText, retryFailed } from './stalled.ts';

export const SYSTEM = 'agentlab'; // who did what agentlab did by itself
export const AUDIT_KEEP = 50;
const AUDIT_TTL_MS = 30 * DAY_MS;
export const CANCELLED_KEEP_MS = 7 * DAY_MS; // a cancelled job is shown, and kept from coming back, this long
const CANCELLED_MAX = 500;
export const PARK_MS = 365 * DAY_MS; // where a paused job waits: far off, until a person resumes it

type Base = Pick<QueueBase<RedisQueueBackend>, 'toKey' | 'backend'>; // a queue or a worker

function key(q: Base, part: string): string {
  return q.toKey(`x:${part}`);
}

// The connection as ioredis has it, for the commands BullMQ's own interface leaves out.
async function redis(q: Base): Promise<Redis> {
  return (await q.backend.client) as unknown as Redis;
}

// A control that does not apply to the job as it is now, said in words.
export class Refused extends Error {
  readonly status: number;
  constructor(message: string, status = 409) {
    super(message);
    this.name = 'Refused';
    this.status = status;
  }
}

// --- the record ------------------------------------------------------------------------------------------------------

const Entry = z.object({ at: z.number(), by: z.string(), what: z.string(), why: z.string().optional() });

function parse<T>(schema: z.ZodType<T>, text: string | null | undefined): T | undefined {
  if (!text) return undefined;
  try {
    const got = schema.safeParse(JSON.parse(text));
    return got.success ? got.data : undefined;
  } catch {
    return undefined;
  }
}

// Records what was done to job `id` (null: to the queue itself).
export async function audit(q: Base, id: string | null, by: string, what: string, why?: string): Promise<void> {
  const k = key(q, id === null ? 'audit' : `audit:${id}`);
  const entry: AuditEntry = { at: Date.now(), by, what, ...(why ? { why } : {}) };
  const client = await redis(q);
  await client
    .multi()
    .rpush(k, JSON.stringify(entry))
    .ltrim(k, -AUDIT_KEEP, -1)
    .expire(k, AUDIT_TTL_MS / SECOND_MS)
    .exec(); // Redis counts seconds
}

export async function auditOf(q: Base, id: string | null, last = AUDIT_KEEP): Promise<AuditEntry[]> {
  const client = await q.backend.client;
  const k = key(q, id === null ? 'audit' : `audit:${id}`);
  return (await client.lrange(k, -last, -1)).flatMap((t) => parse(Entry, t) ?? []);
}

// --- cancelled and paused jobs ---------------------------------------------------------------------------------------

const Cancelled = z.object({ by: z.string(), at: z.number(), view: z.unknown(), data: z.unknown() });
export type Cancelled = z.infer<typeof Cancelled> & { view: JobView };
const Paused = z.object({ by: z.string(), at: z.number(), until: z.number().nullable() });
export type Paused = z.infer<typeof Paused>;

// The jobs cancelled lately, by id.
export async function cancelledJobs(q: Base, now = Date.now()): Promise<Map<string, Cancelled>> {
  const client = await q.backend.client;
  const out = new Map<string, Cancelled>();
  for (const [id, text] of Object.entries(await client.hgetall(key(q, 'cancelled')))) {
    const c = parse(Cancelled, text);
    if (c && now - c.at < CANCELLED_KEEP_MS) out.set(id, c as Cancelled);
  }
  return out;
}

export async function cancelledJob(q: Base, id: string, now = Date.now()): Promise<Cancelled | undefined> {
  const client = await q.backend.client;
  const c = parse(Cancelled, await client.hget(key(q, 'cancelled'), id));
  return c && now - c.at < CANCELLED_KEEP_MS ? (c as Cancelled) : undefined;
}

// Of these job ids, the ones cancelled (one read for all).
export async function whichCancelled(q: Base, ids: readonly string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const client = await q.backend.client;
  const got = await client.hmget(key(q, 'cancelled'), ...ids);
  return new Set(ids.filter((_id, i) => got[i] !== null));
}

// Takes a cancel back (the job may be added again): the Accounts nudges' Undo.
export async function forgetCancelled(q: Base, id: string): Promise<void> {
  const client = await q.backend.client;
  await client.hdel(key(q, 'cancelled'), id);
}

// Records job `id` as cancelled (cancelJob does it; a stack carrying over its own older record too).
export async function recordCancelled(q: Base, id: string, entry: Cancelled): Promise<void> {
  const client = await redis(q);
  const k = key(q, 'cancelled');
  await client.hset(k, { [id]: JSON.stringify(entry) });
  if ((await client.hlen(k)) <= CANCELLED_MAX) return;
  const all = [...(await cancelledJobs(q, entry.at)).entries()].sort((a, b) => a[1].at - b[1].at);
  const keep = new Set(all.slice(-CANCELLED_MAX).map(([i]) => i));
  const drop = Object.keys(await client.hgetall(k)).filter((i) => !keep.has(i));
  if (drop.length) await client.hdel(k, ...drop);
}

export async function pausedJobs(q: Base): Promise<Map<string, Paused>> {
  const client = await q.backend.client;
  const out = new Map<string, Paused>();
  for (const [id, text] of Object.entries(await client.hgetall(key(q, 'paused')))) {
    const p = parse(Paused, text);
    if (p) out.set(id, p);
  }
  return out;
}

export async function pausedJob(q: Base, id: string): Promise<Paused | undefined> {
  const client = await q.backend.client;
  return parse(Paused, await client.hget(key(q, 'paused'), id));
}

async function unpause(q: Base, id: string): Promise<void> {
  const client = await q.backend.client;
  await client.hdel(key(q, 'paused'), id);
}

// What a worker does with a job it took: run it, or not (cancelled, or paused by a person).
export async function markOf(q: Base, id: string): Promise<'run' | 'cancelled' | 'paused'> {
  const client = await q.backend.client;
  const [cancelled, paused] = await Promise.all([
    client.hexists(key(q, 'cancelled'), id),
    client.hexists(key(q, 'paused'), id),
  ]);
  return cancelled ? 'cancelled' : paused ? 'paused' : 'run';
}

// --- the controls ----------------------------------------------------------------------------------------------------

// How a running job is told to stop: its worker, wherever it runs (cancel.ts).
export type StopRunning = (queue: string, id: string, by: string) => void;
let stopRunning: StopRunning = () => undefined;
// -> the one it replaces
export function onStopRunning(fn: StopRunning): StopRunning {
  const before = stopRunning;
  stopRunning = fn;
  return before;
}

async function found(queue: Queue, id: string): Promise<{ job: Job; state: string }> {
  const job = await queue.getJob(id);
  if (!job) throw new Refused('That job is gone.', 404);
  return { job, state: await job.getState() };
}

const LINE = new Set(['waiting', 'prioritized', 'waiting-children', 'delayed']);

// Stops a job for good: one in line goes; a running one is told to stop (its handler stops what it started: its chat,
// its process) and fails as cancelled. Either way it is recorded, so nothing adds it again.
export async function cancelJob(
  queue: Queue,
  id: string,
  by: string,
  view: (job: Job) => Promise<JobView>,
  at = Date.now(),
): Promise<void> {
  if (await cancelledJob(queue, id, at)) return;
  const { job, state } = await found(queue, id);
  if (state === 'completed' || state === 'failed') throw new Refused('It already ended.');
  await recordCancelled(queue, id, { by, at, view: await view(job), data: job.data as unknown }); // first: a scan between sees it
  await unpause(queue, id);
  if (state === 'active') {
    await audit(queue, id, by, 'Cancel asked'); // its worker records when it stopped it
    stopRunning(queue.name, id, by);
    return;
  }
  await audit(queue, id, by, 'Cancelled');
  try {
    await job.remove();
  } catch {
    stopRunning(queue.name, id, by); // a worker took it meanwhile
  }
}

// When a delayed job runs next (epoch ms): its score in the delayed set (BullMQ keeps time * 0x1000 + a counter).
export async function nextTry(queue: Queue, id: string): Promise<number | null> {
  const client = await queue.backend.client;
  const score = await client.zscore(queue.keys.delayed ?? '', id);
  return score === null ? null : Math.floor(Number(score) / 0x1000);
}

// Holds a job in line until a person resumes it; a running job can only be cancelled.
export async function pauseJob(queue: Queue, id: string, by: string): Promise<void> {
  const { job, state } = await found(queue, id);
  if (state === 'active') throw new Refused('It is running: cancel it instead.');
  if (!LINE.has(state)) throw new Refused('It already ended.');
  if (await pausedJob(queue, id)) return;
  const until = state === 'delayed' ? await nextTry(queue, id) : null;
  const client = await queue.backend.client;
  await client.hset(key(queue, 'paused'), { [id]: JSON.stringify({ by, at: Date.now(), until } satisfies Paused) });
  if (state === 'delayed') await job.changeDelay(PARK_MS);
  await audit(queue, id, by, 'Paused');
}

// Back in line: a delayed job to its time again (now, if that passed).
export async function resumeJob(queue: Queue, id: string, by: string): Promise<void> {
  const paused = await pausedJob(queue, id);
  if (!paused) throw new Refused('It is not paused.');
  const { job, state } = await found(queue, id);
  await unpause(queue, id);
  if (state === 'delayed') {
    if (paused.until && paused.until > Date.now()) await job.changeDelay(paused.until - Date.now());
    else await job.promote();
  }
  await audit(queue, id, by, 'Resumed');
}

// A delayed, retrying or paused job, run now.
export async function runJobNow(queue: Queue, id: string, by: string): Promise<void> {
  const paused = await pausedJob(queue, id);
  const { job, state } = await found(queue, id);
  if (state === 'active') throw new Refused('It is running already.');
  if (!LINE.has(state)) throw new Refused('It already ended.');
  if (!paused && state !== 'delayed') throw new Refused('It is next in line already.');
  if (paused) await unpause(queue, id);
  if (state === 'delayed') await job.promote();
  await audit(queue, id, by, 'Run now');
}

export async function retryJob(queue: Queue, id: string, by: string): Promise<void> {
  const { job, state } = await found(queue, id);
  if (state !== 'failed') throw new Refused('Only a failed job can be retried.');
  if (await cancelledJob(queue, id)) throw new Refused('It was cancelled.');
  await retryFailed(queue, job);
  await audit(queue, id, by, 'Retried');
}

export async function dismissJob(queue: Queue, id: string, by: string): Promise<void> {
  const { job, state } = await found(queue, id);
  if (state !== 'failed') throw new Refused('Only a failed job can be dismissed.');
  await job.remove();
  await audit(queue, id, by, 'Dismissed');
}

export async function act(
  queue: Queue,
  id: string,
  action: JobAction,
  by: string,
  view: (job: Job) => Promise<JobView>,
): Promise<void> {
  switch (action) {
    case 'cancel':
      return cancelJob(queue, id, by, view);
    case 'pause':
      return pauseJob(queue, id, by);
    case 'resume':
      return resumeJob(queue, id, by);
    case 'run-now':
      return runJobNow(queue, id, by);
    case 'retry':
      return retryJob(queue, id, by);
    case 'dismiss':
      return dismissJob(queue, id, by);
    default:
      action satisfies never;
  }
}

// A whole queue held (its workers take nothing new; what runs goes on) or let go again.
export async function pauseQueue(queue: Queue, paused: boolean, by: string): Promise<void> {
  if (paused) await queue.pause();
  else await queue.resume();
  await audit(queue, null, by, paused ? 'Paused the queue' : 'Resumed the queue');
}

// A queue emptied of everything: BullMQ's obliterate, then the controls kept beside it, which obliterate leaves. Job ids
// start over after it, so a cancel or pause left on an old id would fall on the new job that takes that id.
export async function obliterateAll(queue: Queue): Promise<void> {
  await queue.obliterate({ force: true });
  const client = await redis(queue);
  let cursor = '0';
  do {
    const [next, keys] = await client.scan(cursor, 'MATCH', key(queue, '*'), 'COUNT', 1000);
    if (keys.length) await client.del(...keys);
    cursor = next;
  } while (cursor !== '0');
}

// --- schedules -------------------------------------------------------------------------------------------------------

const Held = z.object({
  job: z.string(),
  pattern: z.string().nullable(),
  every: z.number().nullable(),
  tz: z.string().nullable(),
  template: z.object({ data: z.unknown(), opts: z.record(z.string(), z.unknown()) }),
  by: z.string(),
  at: z.number(),
});
type Held = z.infer<typeof Held>;

async function heldSchedules(queue: Queue): Promise<Map<string, Held>> {
  const client = await queue.backend.client;
  const out = new Map<string, Held>();
  for (const [name, text] of Object.entries(await client.hgetall(key(queue, 'schedules-paused')))) {
    const h = parse(Held, text);
    if (h) out.set(name, h);
  }
  return out;
}

// Whether a person paused this schedule (whoever brings schedules in line leaves it out until it is resumed).
export async function schedulePaused(queue: Queue, name: string): Promise<boolean> {
  const client = await queue.backend.client;
  return (await client.hexists(key(queue, 'schedules-paused'), name)) === 1;
}

// What a schedule's job is, in words, from its definition: (job name, its data) -> title.
export type ScheduleTitle = (job: string, data: unknown) => string;

function scheduleView(
  queue: Queue,
  name: string,
  s: JobSchedulerJson | Held,
  paused: boolean,
  last: ScheduleRun | undefined,
  title: ScheduleTitle | undefined,
): ScheduleView {
  const live = 'key' in s ? s : undefined;
  const job = live ? live.name : (s as Held).job;
  const data: unknown = live ? live.template?.data : (s as Held).template.data;
  return {
    queue: queue.name,
    name,
    ...(title ? { title: title(job, data ?? {}) } : {}),
    job,
    last: last ?? null,
    pattern: s.pattern ?? null,
    every: s.every ?? null,
    tz: s.tz ?? null,
    next: live?.next ?? null,
    paused,
  };
}

// A schedule's run ended (its worker says so): kept as the schedule's last run.
export async function scheduleRan(q: Base, name: string, ok: boolean, reason?: string): Promise<void> {
  const run: ScheduleRun = { at: Date.now(), ok, reason: ok ? null : (reasonText(reason) ?? 'Failed') };
  const client = await redis(q);
  await client.hset(key(q, 'schedules-last'), name, JSON.stringify(run));
}

// A schedule's run went fine: its earlier failed runs are behind it (the next run is a schedule's retry), so they go.
export async function clearFailedRuns(queue: Queue, name: string): Promise<void> {
  for (const job of await queue.getFailed(0, -1)) {
    if (job.repeatJobKey === name) await job.remove().catch(() => undefined);
  }
}

async function lastRuns(queue: Queue): Promise<Map<string, ScheduleRun>> {
  const client = await queue.backend.client;
  const out = new Map<string, ScheduleRun>();
  for (const [name, text] of Object.entries(await client.hgetall(key(queue, 'schedules-last')))) {
    const run = parse(ScheduleRun, text);
    if (run) out.set(name, run);
  }
  return out;
}

export async function schedulesOf(queue: Queue, title?: ScheduleTitle): Promise<ScheduleView[]> {
  const last = await lastRuns(queue);
  const out: ScheduleView[] = [];
  for (const s of await queue.getJobSchedulers(0, -1, true)) {
    out.push(scheduleView(queue, s.key, s, false, last.get(s.key), title));
  }
  for (const [name, h] of await heldSchedules(queue)) {
    out.push(scheduleView(queue, name, h, true, last.get(name), title));
  }
  return out;
}

export async function pauseSchedule(queue: Queue, name: string, by: string): Promise<void> {
  if (await schedulePaused(queue, name)) return;
  const s = await queue.getJobScheduler(name);
  if (!s) throw new Refused('No such schedule.', 404);
  const held: Held = {
    job: s.name,
    pattern: s.pattern ?? null,
    every: s.every ?? null,
    tz: s.tz ?? null,
    template: { data: s.template?.data ?? {}, opts: { ...s.template?.opts } },
    by,
    at: Date.now(),
  };
  const client = await queue.backend.client;
  await client.hset(key(queue, 'schedules-paused'), { [name]: JSON.stringify(held) });
  await queue.removeJobScheduler(name);
  await audit(queue, null, by, `Paused the ${name} schedule`);
}

export async function resumeSchedule(queue: Queue, name: string, by: string): Promise<void> {
  const held = (await heldSchedules(queue)).get(name);
  if (!held) throw new Refused('It is not paused.');
  const repeat = held.pattern
    ? { pattern: held.pattern, ...(held.tz ? { tz: held.tz } : {}) }
    : { every: held.every ?? HOUR_MS };
  await queue.upsertJobScheduler(name, repeat, { name: held.job, data: held.template.data, opts: held.template.opts });
  const client = await queue.backend.client;
  await client.hdel(key(queue, 'schedules-paused'), name);
  await audit(queue, null, by, `Resumed the ${name} schedule`);
}

// One run of a schedule's job now, paused or not (only one while one waits or runs).
export async function runSchedule(queue: Queue, name: string, by: string): Promise<Job> {
  const live = await queue.getJobScheduler(name);
  const held = live ? undefined : (await heldSchedules(queue)).get(name);
  if (!live && !held) throw new Refused('No such schedule.', 404);
  const job = live?.name ?? held?.job ?? name;
  const data: unknown = live ? (live.template?.data ?? {}) : held?.template.data;
  const opts = live ? (live.template?.opts ?? {}) : (held?.template.opts ?? {});
  const added = await queue.add(job, data ?? {}, { ...opts, deduplication: { id: `run-now-${name}` } });
  await audit(queue, null, by, `Ran the ${name} schedule now`);
  return added;
}
