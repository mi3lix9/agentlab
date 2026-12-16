// The Docket service's jobs on BullMQ (its own Valkey): the queue, what the rest of the service calls Jobs, and the worker
// that runs them. The queue and the worker are closed when the scope they were made in ends.
import { record } from '@agentlab/platform/changes';
import { QueueError } from '@agentlab/platform/io/errors';
import {
  add,
  cancelJob,
  connection as valkey,
  handle,
  openQueue,
  recoverStalled,
  Refused,
  retryFailed,
  stopWorkers,
  titleOf,
  viewOf,
  workerOf,
} from '@agentlab/platform/queue';
import { CallError } from '@agentlab/core';
import type { JobState, JobView } from '@agentlab/core/jobs';
import { UnrecoverableError, type ConnectionOptions, type Job, type JobType, type Queue, type Worker } from 'bullmq';
import { Context, Effect, Layer, type Scope } from 'effect';
import type { Logger } from '@agentlab/platform/log';
import { Database, type Db } from './database.ts';
import type { DocketJobsApi, JobInfo } from './docket-jobs.ts';
import { Log } from './log.ts';
import { DOCKET, failureLine } from './queue.ts';
import {
  DEFS,
  dispatch,
  linearImport,
  linearPush,
  linearRepair,
  linearResync,
  linearSync,
  mergeOk,
  notify,
  RESYNC_PATTERN,
  runStuck,
  type DispatchData,
  type NotifyData,
} from './utils/docket-jobs.ts';

// The queue's own calls to BullMQ; DocketJobs is what the service's features work with.
interface Jobs {
  dispatch(data: DispatchData): Promise<void>;
  notify(data: NotifyData): Promise<void>;
  mergeOk(runId: string, by: string, delayMs: number): Promise<void>;
  undoMerge(runId: string): Promise<boolean>; // false: it already ran (too late to undo)
  linearPush(board: string, issue: string): Promise<void>;
  linearSchedule(board: string, on: boolean): Promise<void>;
  linearImport(board: string, person: string): Promise<string>; // the job's id
  linearRepair(board: string): Promise<string>; // the job's id ('' : one is already waiting)
  runStuck(runId: string, atMs: number): Promise<void>; // a look at `atMs` whether the queued run turned stuck
  ofIssue(issue: string): Promise<JobView[]>;
  list(state?: JobState): Promise<JobInfo[]>;
  find(id: string): Promise<JobInfo | undefined>;
  retry(id: string): Promise<boolean>; // false: it is not a failed job
  dismiss(id: string): Promise<boolean>;
  failedFor(agents: string[]): Promise<JobInfo[]>; // failed calls to these agents
  // every job in line or running for the board or its issues, cancelled as `by` (the queue's cancel); how many
  cancelFor(board: string, issues: string[], by: string): Promise<number>;
}

// The queue's jobs as Effects that fail with a QueueError: each call to BullMQ is made inside Effect.tryPromise.
function effectJobs(jobs: Jobs, queue = DOCKET): DocketJobsApi {
  const attempt = <A>(call: () => Promise<A>): Effect.Effect<A, QueueError> =>
    Effect.tryPromise({ try: call, catch: (cause) => new QueueError({ queue, cause }) });
  return {
    dispatch: (d) => attempt(() => jobs.dispatch(d)),
    notify: (d) => attempt(() => jobs.notify(d)),
    mergeOk: (runId, by, delayMs) => attempt(() => jobs.mergeOk(runId, by, delayMs)),
    undoMerge: (runId) => attempt(() => jobs.undoMerge(runId)),
    linearPush: (board, issue) => attempt(() => jobs.linearPush(board, issue)),
    linearSchedule: (board, on) => attempt(() => jobs.linearSchedule(board, on)),
    linearImport: (board, person) => attempt(() => jobs.linearImport(board, person)),
    linearRepair: (board) => attempt(() => jobs.linearRepair(board)),
    runStuck: (runId, atMs) => attempt(() => jobs.runStuck(runId, atMs)),
    ofIssue: (issue) => attempt(() => jobs.ofIssue(issue)),
    list: (state) => attempt(() => jobs.list(state)),
    find: (id) => attempt(() => jobs.find(id)),
    retry: (id) => attempt(() => jobs.retry(id)),
    dismiss: (id) => attempt(() => jobs.dismiss(id)),
    failedFor: (agents) => attempt(() => jobs.failedFor(agents)),
    cancelFor: (board, issues, by) => attempt(() => jobs.cancelFor(board, issues, by)),
  };
}

const STATES: JobType[] = ['waiting', 'prioritized', 'delayed', 'active', 'failed'];
const LIMIT = 500;
const PUSH_DEBOUNCE_MS = 2000; // edits made within this collapse into one push

function idOf(d: DispatchData, now: number): string {
  switch (d.call) {
    case 'runMention':
      return `mention-${d.input.mentionId}`;
    case 'startRun':
      return `start-${d.request ?? d.input.runId}`;
    case 'stopRun':
      return `stop-${d.request ?? d.input.runId}`;
    case 'decide':
      return `decide-${d.request ?? `${d.input.runId}-${d.input.ask}-${now}`}`;
    case 'steer':
      return `steer-${d.comment}`;
  }
}

function about(job: Job): { issue?: string; agent?: string; runId?: string } {
  const data = job.data as Record<string, unknown>;
  const input = (data['input'] ?? {}) as Record<string, unknown>;
  return {
    ...(typeof data['issue'] === 'string' ? { issue: data['issue'] } : {}),
    ...(typeof data['agent'] === 'string' ? { agent: data['agent'] } : {}),
    ...(typeof data['runId'] === 'string'
      ? { runId: data['runId'] }
      : typeof input['runId'] === 'string'
        ? { runId: input['runId'] }
        : {}),
  };
}

const BULL: Record<JobState, JobType[]> = {
  waiting: ['waiting', 'prioritized'],
  paused: ['waiting', 'prioritized', 'delayed'],
  delayed: ['delayed'],
  retrying: ['delayed'],
  active: ['active'],
  cancelling: ['active'],
  failed: ['failed'],
  cancelled: ['failed'],
  completed: ['completed'],
};

async function infoOf(queue: Queue, job: Job): Promise<JobInfo> {
  const data = job.data as Record<string, unknown>;
  const a = about(job);
  return {
    view: await viewOf(queue, job, titleOf(DEFS, job)),
    issue: a.issue ?? '',
    agent: a.agent ?? '',
    person: typeof data['person'] === 'string' ? data['person'] : '',
    data: job.data,
  };
}

// A start the agent already answered (or gave up on) must not swallow a new try of the same run: BullMQ keeps an ended job's id.
async function dropEnded(queue: Queue, id: string): Promise<void> {
  const job = await queue.getJob(id);
  if (job && ((await job.isCompleted()) || (await job.isFailed()))) await job.remove();
}

function bullJobs(queue: Queue, now: () => number): Jobs {
  const list = async (states: JobType[] = STATES): Promise<Job[]> => queue.getJobs(states, 0, LIMIT - 1);
  return {
    dispatch: async (data) => {
      const jobId = idOf(data, now());
      if (data.call === 'startRun') await dropEnded(queue, jobId);
      await add(queue, dispatch, data, { jobId });
    },
    notify: async (data: NotifyData) => {
      await add(queue, notify, data, { jobId: `notify-${data.notice}` });
    },
    mergeOk: async (runId, by, delayMs) => {
      await add(queue, mergeOk, { runId, by }, { jobId: `merge-ok-${runId}-${now()}`, delay: delayMs });
    },
    undoMerge: async (runId) => {
      let removed = false;
      for (const job of await list(['delayed', 'waiting'])) {
        if (job.name !== mergeOk.name || about(job).runId !== runId) continue;
        try {
          await job.remove();
          removed = true;
        } catch {
          return false; // it started meanwhile
        }
      }
      return removed;
    },
    linearPush: async (board, issue) => {
      await add(
        queue,
        linearPush,
        { board, issue },
        { deduplication: { id: `push-${issue}` }, delay: PUSH_DEBOUNCE_MS },
      );
    },
    linearSchedule: async (board, on) => {
      const id = `linear-${board}`;
      const resync = `linear-resync-${board}`;
      if (!on) {
        await queue.removeJobScheduler(id);
        await queue.removeJobScheduler(resync);
        return;
      }
      await queue.upsertJobScheduler(
        id,
        { every: 30_000 },
        { name: linearSync.name, data: { board }, opts: linearSync.options },
      );
      await queue.upsertJobScheduler(
        resync,
        { pattern: RESYNC_PATTERN },
        { name: linearResync.name, data: { board }, opts: linearResync.options },
      );
    },
    linearImport: async (board, person) => {
      const job = await add(queue, linearImport, { board, person }, { jobId: `import-${board}` });
      return job?.id ?? `import-${board}`;
    },
    linearRepair: async (board) => {
      const job = await add(queue, linearRepair, { board }, { deduplication: { id: `repair-${board}` } });
      return job?.id ?? '';
    },
    runStuck: async (runId, atMs) => {
      await add(queue, runStuck, { runId }, { jobId: `stuck-${runId}-${atMs}`, delay: Math.max(0, atMs - now()) });
    },
    ofIssue: async (issue) => {
      const out: JobView[] = [];
      for (const job of await list([...STATES, 'completed'])) {
        if (about(job).issue === issue) out.push(await viewOf(queue, job, titleOf(DEFS, job)));
      }
      return out.sort((a, b) => b.createdAt - a.createdAt).slice(0, 20);
    },
    list: async (state) => {
      const out: JobInfo[] = [];
      for (const job of await list(state ? BULL[state] : [...STATES, 'completed'])) {
        const info = await infoOf(queue, job);
        if (!state || info.view.state === state) out.push(info);
      }
      return out;
    },
    find: async (id) => {
      const job = await queue.getJob(id);
      return job ? infoOf(queue, job) : undefined;
    },
    retry: async (id) => {
      const job = await queue.getJob(id);
      if (!job || !(await job.isFailed())) return false;
      await retryFailed(queue, job);
      return true;
    },
    dismiss: async (id) => {
      const job = await queue.getJob(id);
      if (!job || !(await job.isFailed())) return false;
      await job.remove();
      return true;
    },
    failedFor: async (agents) => {
      const failed = await list(['failed']);
      const theirs = failed.filter((j) => j.name === dispatch.name && agents.includes(about(j).agent ?? ''));
      return Promise.all(theirs.map((j) => infoOf(queue, j)));
    },
    cancelFor: async (board, issues, by) => {
      const of = new Set(issues);
      let cancelled = 0;
      for (const job of await list(['waiting', 'prioritized', 'delayed', 'active'])) {
        const data = job.data as Record<string, unknown>;
        if (!of.has(about(job).issue ?? '') && data['board'] !== board) continue;
        try {
          await cancelJob(queue, job.id ?? '', by, (j) => viewOf(queue, j, titleOf(DEFS, j)));
          cancelled++;
        } catch (error) {
          if (!(error instanceof Refused)) throw error; // it ended meanwhile
        }
      }
      return cancelled;
    },
  };
}

// What each job does when it runs, as the entry puts the features' parts together.
export interface Workers {
  call: (d: DispatchData) => Promise<void>; // over the agent's live link
  unreached: (d: DispatchData, reason: string) => Promise<void>; // its last try failed
  missed: (d: DispatchData, why: string) => Promise<void>; // a try failed, and it is tried again
  mergeOk: (runId: string, by: string) => Promise<void>;
  notify: (d: NotifyData) => Promise<void>;
  linearSync: (board: string) => Promise<void>;
  linearPush: (board: string, issue: string) => Promise<void>;
  linearImport: (
    board: string,
    last: boolean,
    progress: (done: number, total: number) => Promise<void>,
  ) => Promise<void>;
  linearRepair: (board: string, progress: (done: number, total: number) => Promise<void>) => Promise<void>;
  linearResync: (board: string) => Promise<void>;
  runStuck: (runId: string) => Promise<void>;
}

// A call the agent refused for a reason no retry changes (it doesn't know the run, the input broke the contract).
function refusedForGood(error: unknown): error is CallError {
  return error instanceof CallError && [400, 403, 404, 409].includes(error.status);
}

// Why a call did not go through, in words for the people who see it on the issue; the technical reason goes to the log.
function plainWhy(d: DispatchData, error: unknown): string {
  if (error instanceof CallError && error.status === 0) return `${d.agent} isn’t reachable right now`;
  if (refusedForGood(error)) return `${d.agent} turned it down: ${error.message}`;
  return `${d.agent} couldn’t take it`;
}

function startWorker(connection: ConnectionOptions, ctx: { log: Logger; db: Db }, w: Workers): Worker {
  const worker = workerOf(
    DOCKET,
    [
      handle(dispatch, async (data, job) => {
        try {
          await w.call(data);
        } catch (error) {
          ctx.log.warn(
            `${data.call} to ${data.agent} did not go through:`,
            error instanceof Error ? error.message : error,
          );
          const why = plainWhy(data, error);
          const out = refusedForGood(error) ? new UnrecoverableError(why) : new Error(why);
          if (out instanceof UnrecoverableError || job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) {
            await w.unreached(data, why).catch((e: unknown) => {
              ctx.log.error(`showing the failed ${data.call} on its issue failed:`, e);
            });
          } else {
            await w.missed(data, why);
          }
          throw out;
        }
      }),
      handle(mergeOk, async (data) => w.mergeOk(data.runId, data.by)),
      handle(notify, async (data) => w.notify(data)),
      handle(linearSync, async (data) => w.linearSync(data.board)),
      handle(linearPush, async (data, job) => {
        await job.removeDeduplicationKey(); // an edit made during this push queues the next one
        await w.linearPush(data.board, data.issue);
      }),
      handle(linearImport, async (data, job) =>
        w.linearImport(data.board, job.attemptsMade + 1 >= (job.opts.attempts ?? 1), (done, total) =>
          job.updateProgress({ done, total }),
        ),
      ),
      handle(linearRepair, async (data, job) =>
        w.linearRepair(data.board, (done, total) => job.updateProgress({ done, total })),
      ),
      handle(linearResync, async (data) => w.linearResync(data.board)),
      handle(runStuck, async (data) => w.runStuck(data.runId)),
    ],
    connection,
    { concurrency: 8 },
  );
  worker.on('failed', (job, error) => {
    ctx.log.warn(`job ${job?.name ?? '?'} ${job?.id ?? ''} failed:`, failureLine(error));
    // out of tries, a call to an agent is counted for its owner (Needs you) and shown on its issue: no row says so
    if (job?.name !== dispatch.name) return;
    const data = job.data as DispatchData;
    void job
      .isFailed()
      .then((failed) => {
        if (!failed) return;
        record(ctx.db.$client, 'jobs', data.agent);
        record(ctx.db.$client, 'issue', data.issue);
      })
      .catch((e: unknown) => {
        ctx.log.warn(`reading job ${job.id ?? ''} failed:`, e);
      });
  });
  return worker;
}

// An agent's link is live again: its calls waiting for their next try go now.
async function promoteFor(queue: Queue, agent: string): Promise<void> {
  for (const job of await queue.getJobs(['delayed'], 0, LIMIT - 1)) {
    if (job.name === dispatch.name && about(job).agent === agent) await job.promote();
  }
}

export interface DocketQueueApi {
  readonly queue: Queue;
  readonly jobs: DocketJobsApi;
  // an agent's link is live again: its calls waiting for their next try go now
  readonly promote: (agent: string) => Effect.Effect<void, QueueError>;
  // the jobs a restart stopped, back in line (their ids)
  readonly recover: Effect.Effect<string[], QueueError>;
  // the worker that runs the jobs, stopped when the scope it is made in ends
  readonly work: (workers: Workers) => Effect.Effect<Worker, never, Scope.Scope>;
}

export class DocketQueue extends Context.Service<DocketQueue, DocketQueueApi>()('agentlab/DocketQueue') {
  // `connection`: the Valkey the queue is on (the environment's: none given); `now`: the clock a delay is counted from
  static make(
    connection: ConnectionOptions = valkey(),
    now: () => number = Date.now,
  ): Effect.Effect<DocketQueueApi, QueueError, Log | Database | Scope.Scope> {
    return Effect.gen(function* make() {
      const log = yield* Log;
      const db = yield* Database;
      const queue = yield* Effect.acquireRelease(openQueue(DOCKET, connection), (q) => Effect.promise(() => q.close()));
      const failing = (cause: unknown) => new QueueError({ queue: DOCKET, cause });
      return {
        queue,
        jobs: effectJobs(bullJobs(queue, now)),
        promote: (agent) => Effect.tryPromise({ try: () => promoteFor(queue, agent), catch: failing }),
        recover: Effect.tryPromise({ try: () => recoverStalled(queue), catch: failing }),
        work: (workers) =>
          Effect.acquireRelease(
            Effect.sync(() => startWorker(connection, { log, db }, workers)),
            (worker) => Effect.promise(() => stopWorkers([worker])),
          ),
      };
    });
  }

  static layer(
    connection?: ConnectionOptions,
    now?: () => number,
  ): Layer.Layer<DocketQueue, QueueError, Log | Database> {
    return Layer.effect(DocketQueue, DocketQueue.make(connection, now));
  }
}
