// A kind of job: its queue, name, Zod-checked data and a title for UIs. Every queue and worker in agentlab is made here,
// so every job gets the same retries, retention and stalled-job recovery, every worker the same stop (its jobs go back
// in line to carry on after the restart instead of being left to stall) and the same cancel (the job's handler is
// told through its signal and stops what it started).
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  DelayedError,
  Queue,
  QueueEvents,
  UnrecoverableError,
  WaitingError,
  Worker,
  type ConnectionOptions,
  type Job,
  type JobsOptions,
  type WorkerOptions,
} from 'bullmq';
import type { JobLink } from '@agentlab/core/jobs';
import { Effect } from 'effect';
import { z } from 'zod';
import { edge } from '../io/edge.ts';
import { QueueError } from '../io/errors.ts';
import { after as later, every, type Timer } from '../io/time.ts';
import { PREFIX } from './connection.ts';
import {
  audit,
  auditOf,
  cancelledJob,
  clearFailedRuns,
  markOf,
  onStopRunning,
  PARK_MS,
  scheduleRan,
  SYSTEM,
  whichCancelled,
} from './control.ts';
import { recoverJob, type Resumable, type Resume } from './stalled.ts';
import type { Named } from './view.ts';
import { JOB_DEFAULTS, RELEASE_AFTER_MS, WORKER_DEFAULTS } from './defaults.ts';

export interface JobDef<S extends z.ZodType = z.ZodType> {
  readonly queue: string;
  readonly name: string;
  readonly schema: S;
  readonly options: JobsOptions;
  readonly title: (data: z.output<S>) => string;
  readonly link?: ((data: z.output<S>) => JobLink | undefined) | undefined;
}

export function defineJob<S extends z.ZodType>(def: {
  queue: string;
  name: string;
  schema: S;
  title: (data: z.output<S>) => string;
  link?: (data: z.output<S>) => JobLink | undefined; // what it is for: its chat, its PR, its card
  options?: JobsOptions;
}): JobDef<S> {
  return { ...def, options: def.options ?? {} };
}

// Every queue and worker made here that is not closed yet, with where it was made (under bun test): what a test run
// left open is a leak the test guard names (tests/support/guard.ts).
const made = new Map<Queue | Worker, string>();

function track<T extends Queue | Worker>(it: T): T {
  for (const q of made.keys()) if (q.closing) made.delete(q);
  made.set(it, process.env['NODE_ENV'] === 'test' ? (new Error('made here').stack ?? '') : '');
  return it;
}

export function openQueues(): { kind: 'queue' | 'worker'; name: string; at: string }[] {
  return [...made].flatMap(([q, at]) =>
    q.closing ? [] : [{ kind: q instanceof Worker ? ('worker' as const) : ('queue' as const), name: q.name, at }],
  );
}

export const openQueue = (name: string, connection: ConnectionOptions): Effect.Effect<Queue, QueueError> =>
  Effect.try({
    try: () => track(new Queue(name, { connection, prefix: PREFIX, defaultJobOptions: JOB_DEFAULTS })),
    catch: (cause) => new QueueError({ queue: name, cause }),
  });

export function queueOf(name: string, connection: ConnectionOptions): Queue {
  return edge.sync(openQueue(name, connection));
}

// A queue's events, for waiting on a job's result (Job.waitUntilFinished). They are read from a little before now, not
// from whenever the first read reaches Valkey: a job finishing in between would never be heard.
export const openEvents = (name: string, connection: ConnectionOptions): Effect.Effect<QueueEvents, QueueError> =>
  Effect.try({
    try: () => new QueueEvents(name, { connection, prefix: PREFIX, lastEventId: `${Date.now() - EVENTS_BACK_MS}-0` }),
    catch: (cause) => new QueueError({ queue: name, cause }),
  });

export function eventsOf(name: string, connection: ConnectionOptions): QueueEvents {
  return edge.sync(openEvents(name, connection));
}

const EVENTS_BACK_MS = 5_000;

// Adds a job after checking its data; `opts.jobId` makes adding the same job twice a no-op (BullMQ refuses ':' in it),
// and a job id a person cancelled is never added again (null then).
export async function add<S extends z.ZodType>(
  queue: Queue,
  def: JobDef<S>,
  data: z.input<S>,
  opts: JobsOptions = {},
): Promise<Job | null> {
  if (queue.name !== def.queue) throw new Error(`${def.name} belongs to queue ${def.queue}, not ${queue.name}`);
  const checked = def.schema.parse(data);
  if (opts.jobId && (await cancelledJob(queue, opts.jobId))) return null;
  return queue.add(def.name, checked, { ...def.options, ...opts });
}

export interface Handler {
  readonly def: JobDef;
  readonly run: (data: unknown, job: Job, cancelled: AbortSignal) => Promise<unknown>;
  // what a job of this kind has left to do once its worker kept going away (stalled.ts); none: it starts over, counted
  readonly resume?: Resumable;
}

// A job kind and what runs it; its data reaches `run` already checked against its schema. `cancelled` aborts when a
// person cancels the job: the handler stops what it started (a chat, a process) and returns or throws. `resume` says,
// from the job's data, whether its work goes on without it (a started chat) once its worker went away: the job then
// goes back in line however often that happens, the moment BullMQ fails it as stalled and again on the next start.
export function handle<S extends z.ZodType>(
  def: JobDef<S>,
  run: (data: z.output<S>, job: Job, cancelled: AbortSignal) => Promise<unknown>,
  resume?: (data: z.output<S>, job: Job) => Resume | Promise<Resume>,
): Handler {
  const parsed = (job: Job): z.ZodSafeParseResult<z.output<S>> => def.schema.safeParse(job.data);
  return {
    def,
    run: (data, job, cancelled) => run(data as z.output<S>, job, cancelled),
    ...(resume
      ? {
          resume: (job: Job) => {
            const data = parsed(job);
            return data.success ? resume(data.data, job) : 'lost'; // data that does not fit is a bug no retry fixes
          },
        }
      : {}),
  };
}

// The `resume` of a queue's handlers as one function of the job (a kind with none starts over, counted).
export function resumeOf(handlers: readonly Handler[]): Resumable {
  const by = new Map(handlers.map((h) => [h.def.name, h.resume]));
  return (job) => by.get(job.name)?.(job) ?? 'again';
}

// --- a job's run, its cancel and its worker's stop -------------------------------------------------------------------

interface Running {
  job: Job;
  token: string;
  worker: Worker;
  stopping: AbortSignal;
  cancelled: AbortSignal;
}

const running = new AsyncLocalStorage<Running>();
const stoppers = new WeakMap<Worker, AbortController>();
const NEVER = new AbortController().signal;

// A job let go because its worker stops: it goes back to waiting, to carry on where it left off after the restart.
export class ReleasedError extends Error {
  constructor() {
    super('its worker stopped');
    this.name = 'ReleasedError';
  }
}

// A job a person cancelled: failed for good, never tried again.
export class CancelledError extends UnrecoverableError {
  constructor(by: string) {
    super(`Cancelled by ${by}`);
    this.name = 'CancelledError';
  }
}

// The running job's cancel signal (one that never aborts outside a worker): for code deep inside a handler.
export function jobCancelled(): AbortSignal {
  return running.getStore()?.cancelled ?? NEVER;
}

// Waits `ms`; in a job whose worker stops meanwhile, lets the job go at once (ReleasedError), and in one a person
// cancels, ends it (CancelledError). Long waits in a job use this, so a restart never leaves the job to stall. `ends`
// cuts the wait short (it returns, its timer cleared), in a job or outside one.
export async function idle(ms: number, ends?: AbortSignal): Promise<void> {
  const run = running.getStore();
  const check = (): void => {
    if (!run) return;
    if (run.cancelled.aborted) throw new CancelledError(String(run.cancelled.reason ?? 'a person'));
    if (run.stopping.aborted) throw new ReleasedError();
  };
  check();
  const wakers = [run?.stopping, run?.cancelled, ends].filter((s) => s !== undefined);
  if (wakers.some((s) => s.aborted)) {
    check();
    return;
  }
  await new Promise<void>((resolve) => {
    const done = (): void => {
      timer.cancel();
      for (const s of wakers) s.removeEventListener('abort', done);
      resolve();
    };
    const timer = later(ms, done);
    for (const s of wakers) s.addEventListener('abort', done, { once: true });
  });
  check();
}

// In a job: runs it again at `at` (epoch ms) with its data and tries kept, its worker's slot free meanwhile; for a wait
// on something outside it (a usage limit, an owner's answer), recorded on the job with `why` (once, not each time the
// same wait comes round again). It never returns there: the job runs again from the top, so what it did before must be
// in its data. Outside a worker (tests, inline runs) it returns at once.
export async function delayUntil(at: number, why: string): Promise<void> {
  const run = running.getStore();
  if (!run) return;
  const id = run.job.id ?? '';
  const [last] = await auditOf(run.worker, id, 1);
  if (last?.what !== 'Waiting' || last.why !== why) await audit(run.worker, id, SYSTEM, 'Waiting', why);
  await run.job.moveToDelayed(Math.ceil(Math.max(at, Date.now())), run.token);
  throw new DelayedError(why);
}

export const USAGE_LIMIT = 'the usage limit';
export const LIMIT_LOOK_AGAIN_MS = 60_000;

// The one usage-limit policy: a job that hits the limit waits, delayed with its slot free, until the limit resets
// (`resetAt`, epoch ms), or looks again in a minute when nothing says when.
export async function waitOutUsageLimit(resetAt: number | null | undefined): Promise<void> {
  await delayUntil(resetAt ?? Date.now() + LIMIT_LOOK_AGAIN_MS, USAGE_LIMIT);
}

// Once the signal aborted and `ms` passed: a job still running is let go.
function after(signal: AbortSignal, ms: number, error: () => Error): { gone: Promise<never>; clear: () => void } {
  let timer: Timer | undefined;
  let start = (): void => undefined;
  const gone = new Promise<never>((_resolve, reject) => {
    start = () => {
      timer = later(ms, () => {
        reject(error());
      });
    };
    if (signal.aborted) start();
    else signal.addEventListener('abort', start, { once: true });
  });
  gone.catch(() => undefined);
  return {
    gone,
    clear: () => {
      timer?.cancel();
      signal.removeEventListener('abort', start);
    },
  };
}

export const CANCEL_GRACE_MS = 5_000; // how long a cancelled job's handler gets to stop what it started
const CANCEL_POLL_MS = 1_000; // how often a worker looks whether a person cancelled one of its running jobs

// This process's workers by queue: a cancel made here reaches its running job at once (others' within CANCEL_POLL_MS).
const local = new Map<string, Set<Worker>>();
onStopRunning((queue, id, by) => {
  for (const w of local.get(queue) ?? []) w.cancelJob(id, by);
});

export function workerOf(
  queue: string,
  handlers: readonly Handler[],
  connection: ConnectionOptions,
  opts: Partial<WorkerOptions> = {},
  releaseAfterMs = RELEASE_AFTER_MS,
): Worker {
  const byName = new Map(handlers.map((h) => [h.def.name, h]));
  for (const h of handlers) {
    if (h.def.queue !== queue) throw new Error(`${h.def.name} belongs to queue ${h.def.queue}, not ${queue}`);
  }
  const stop = new AbortController();
  const mine = new Set<string>(); // ids of the jobs running here
  let runs: Queue | undefined; // for clearing a schedule's failed runs once one goes fine
  const runJob = async (job: Job, token?: string, signal?: AbortSignal): Promise<unknown> => {
    const handler = byName.get(job.name);
    // a job nobody here knows, or data that doesn't fit, is a bug: no retry will fix it
    if (!handler) throw new UnrecoverableError(`no worker for job ${job.name} in queue ${queue}`);
    const parsed = handler.def.schema.safeParse(job.data);
    if (!parsed.success) throw new UnrecoverableError(`bad data: ${z.prettifyError(parsed.error)}`);
    if (!token) return handler.run(parsed.data, job, NEVER);
    const id = job.id ?? '';
    const mark = await markOf(worker, id);
    if (mark === 'cancelled') throw new CancelledError((await cancelledJob(worker, id))?.by ?? 'a person');
    if (mark === 'paused') {
      await job.moveToDelayed(Date.now() + PARK_MS, token); // until a person resumes it
      throw new DelayedError('paused');
    }
    const cancel = new AbortController();
    const onAbort = (): void => {
      cancel.abort(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    mine.add(id);
    const work = running.run({ job, token, worker, stopping: stop.signal, cancelled: cancel.signal }, () =>
      handler.run(parsed.data, job, cancel.signal),
    );
    const release = after(stop.signal, releaseAfterMs, () => new ReleasedError());
    const cancelled = after(cancel.signal, CANCEL_GRACE_MS, () => new CancelledError(String(cancel.signal.reason)));
    try {
      const result = await Promise.race([work, release.gone, cancelled.gone]);
      if (cancel.signal.aborted) throw new CancelledError(String(cancel.signal.reason));
      return result;
    } catch (error) {
      if (cancel.signal.aborted) {
        work.catch(() => undefined);
        throw error instanceof CancelledError ? error : new CancelledError(String(cancel.signal.reason));
      }
      if (!(error instanceof ReleasedError)) throw error;
      work.catch(() => undefined); // it may still end; the job is back in line either way
      await job.moveToWait(token); // not a stall: neither a try nor a stall is counted
      throw new WaitingError();
    } finally {
      release.clear();
      cancelled.clear();
      signal?.removeEventListener('abort', onAbort);
      mine.delete(id);
    }
  };
  const worker: Worker = edge.sync(
    Effect.try({
      try: () => new Worker(queue, runJob, { connection, prefix: PREFIX, ...WORKER_DEFAULTS, ...opts }),
      catch: (cause) => new QueueError({ queue, cause }),
    }),
  );
  // a cancelled job leaves the failed list: the cancel's record shows it
  worker.on('failed', (job, error) => {
    if (job && error instanceof CancelledError) {
      audit(worker, job.id ?? '', SYSTEM, 'Cancelled', 'its worker stopped it').catch(() => undefined);
      job.remove().catch(() => undefined);
    }
    if (job?.repeatJobKey) scheduleRan(worker, job.repeatJobKey, false, error.message).catch(() => undefined);
    // BullMQ fails a stalled job a minute after the restart that left it so, after the start's look at the failed ones:
    // one whose work goes on is put back in line now, not at the next restart
    const resume = job ? byName.get(job.name)?.resume : undefined;
    if (job && resume && !worker.closing) {
      runs ??= queueOf(queue, connection);
      recoverJob(runs, job, resume).catch(() => undefined);
    }
  });
  worker.on('completed', (job) => {
    if (!job.repeatJobKey) return;
    scheduleRan(worker, job.repeatJobKey, true).catch(() => undefined);
    if (worker.closing) return; // a queue made now would outlive the worker: 'closed' has closed what it had
    runs ??= queueOf(queue, connection);
    clearFailedRuns(runs, job.repeatJobKey).catch(() => undefined);
  });
  // a cancel made in another process: read, never written, while jobs run here
  const poll = every(CANCEL_POLL_MS, () => {
    if (!mine.size) return;
    void whichCancelled(worker, [...mine]).then(
      async (ids) => {
        for (const id of ids) worker.cancelJob(id, (await cancelledJob(worker, id))?.by ?? 'a person');
      },
      () => undefined,
    );
  });
  worker.on('closing', () => {
    poll.cancel();
  });
  if (!local.has(queue)) local.set(queue, new Set());
  local.get(queue)?.add(worker);
  worker.on('closed', () => {
    void runs?.close();
    local.get(queue)?.delete(worker);
  });
  stoppers.set(worker, stop);
  return track(worker);
}

// A planned stop (SIGTERM): the workers take no more jobs, and each running job ends or, after RELEASE_AFTER_MS (at
// once while it waits in `idle`), goes back to waiting; the restart picks it up again without counting a stall.
export async function stopWorkers(workers: readonly Worker[]): Promise<void> {
  for (const w of workers) stoppers.get(w)?.abort();
  await Promise.all(workers.map((w) => w.close()));
}

export function titleOf(defs: readonly JobDef[], job: Pick<Job, 'name' | 'data'>): string {
  return describeJob(defs, job).title;
}

// A job's title and, when its definition knows one, the link to what it is for.
export function describeJob(defs: readonly JobDef[], job: Pick<Job, 'name' | 'data'>): Named {
  const def = defs.find((d) => d.name === job.name);
  const parsed = def?.schema.safeParse(job.data);
  if (!def || !parsed?.success) return { title: job.name };
  const link = def.link?.(parsed.data);
  return link ? { title: def.title(parsed.data), link } : { title: def.title(parsed.data) };
}
