// The watch's jobs on the agent's own queue (`watch`, its Valkey): each step a job the hub's Jobs page shows and
// controls, the release poll and the checks job schedulers, the window's end a delayed job. Job ids come from the
// watch, so a step sent twice is one job.
import type { ConnectionOptions, Job, Queue, Worker } from 'bullmq';
import { DelayedError } from 'bullmq';
import { add, defineJob, handle, idle, workerOf, type JobDef } from '@agentlab/platform/queue';
import { z } from 'zod';
import type { Ctx } from '@/core/agent-ctx.ts';
import * as engine from './engine.ts';

export const WATCH = engine.WATCH;
const STEP_SLOTS = 16; // the watch queue's concurrency: the jobs running at once, not a limit on watches
export const LOOK = 'watch-look'; // the looks into claims, on their own lane

const Id = z.object({ watchId: z.string().min(1) });
const Step = Id.extend({
  sent: z.boolean().default(false),
  reminded: z.boolean().default(false),
  retried: z.boolean().default(false), // a turn a provider error cut was tried again once
  sinceMs: z.number().optional(), // a job queued before ms (`since`, seconds) starts its chat's clock again
});
const HitStep = Step.extend({ hitId: z.string().min(1) });
const short = (id: string) => id.replace(/-[a-z0-9]+$/, '').replace(/-(\d+)$/, '#$1');
const opts = {
  attempts: 3,
  backoff: { type: 'exponential' as const, delay: 30_000 },
  removeOnComplete: { age: 86400 },
};

export const explore = defineJob({
  queue: WATCH,
  name: 'watch-explore',
  schema: Step,
  title: (d) => `Map the logs and errors of ${short(d.watchId)}`,
  options: { ...opts, attempts: 2 },
});
export const validate = defineJob({
  queue: WATCH,
  name: 'watch-validate',
  schema: Id,
  title: (d) => `Look over what ${short(d.watchId)}'s checks will read`,
  options: opts,
});
export const release = defineJob({
  queue: WATCH,
  name: 'watch-release',
  schema: Id,
  title: (d) => `See whether ${short(d.watchId)} is in production`,
  options: { ...opts, removeOnComplete: true, removeOnFail: { age: 86400 } },
});
// one turn of the shared read-only check chat, begun by this watch's schedule (or its owner's "check now": `now`), also
// covering the running watches due soon; checkId: the check it sent, followed again after a crash; t3Down: the times it
// waited for T3's server to run again
export const check = defineJob({
  queue: WATCH,
  name: 'watch-check',
  schema: Id.extend({
    checkId: z.string().optional(),
    t3Down: z.number().optional(),
    now: z.boolean().optional(),
  }),
  title: (d) => `Check ${short(d.watchId)} in production`,
  options: { ...opts, attempts: 2, removeOnComplete: { count: 200 } },
});
export const wake = defineJob({
  queue: WATCH,
  name: 'watch-wake',
  schema: Step,
  title: (d) => `Triage what a check found on ${short(d.watchId)}`,
  options: { ...opts, attempts: 2 },
});
export const fix = defineJob({
  queue: WATCH,
  name: 'watch-fix',
  schema: HitStep,
  title: (d) => `Draft the fix for ${short(d.watchId)}`,
  options: { ...opts, attempts: 2 },
});
export const review = defineJob({
  queue: WATCH,
  name: 'watch-review',
  schema: HitStep.pick({ watchId: true, hitId: true }),
  title: (d) => `Look for the review of ${short(d.watchId)}'s fix`,
  options: { ...opts, removeOnComplete: true, removeOnFail: { age: 86400 } }, // one short look a minute
});
export const merge = defineJob({
  queue: WATCH,
  name: 'watch-merge',
  schema: HitStep.pick({ watchId: true, hitId: true }),
  title: (d) => `Merge the fix for ${short(d.watchId)}`,
  options: { ...opts, attempts: 1, removeOnComplete: true, removeOnFail: true }, // its id comes back on Try again
});
export const investigate = defineJob({
  queue: LOOK,
  name: 'watch-investigate',
  schema: Step.extend({ claimId: z.string().min(1) }),
  title: (d) => `Look into a claim of ${short(d.watchId)} production didn't confirm`,
  options: { ...opts, attempts: 2 },
});
export const end = defineJob({
  queue: WATCH,
  name: 'watch-end',
  schema: Id,
  title: (d) => `End the watch on ${short(d.watchId)}`,
  options: opts,
});
// waits for a connector's sign-in to finish (its token file written after `since`, epoch ms), then registers it and looks
// at its sign-in at once, so the watches held on it go on within seconds; one at a time per connector
export const signinFollow = defineJob({
  queue: WATCH,
  name: 'watch-signin-follow',
  schema: z.object({ server: z.string().min(1), since: z.number() }),
  title: (d) => `Follow the ${d.server} sign-in to its end`,
  options: { ...opts, attempts: 1, removeOnComplete: true },
});

export const WATCH_DEFS: JobDef[] = [
  explore,
  validate,
  release,
  check,
  wake,
  fix,
  review,
  merge,
  end,
  investigate,
  signinFollow,
];
const BY_NAME = new Map<string, JobDef>(WATCH_DEFS.map((def) => [def.name, def]));

// The queues behind the engine's steps: each job on its own definition's queue.
export function bullJobs(queues: Record<typeof WATCH | typeof LOOK, Queue>): engine.WatchJobs {
  const queue = queues[WATCH];
  return {
    add: async (name, data, o = {}) => {
      const def = BY_NAME.get(name);
      if (!def) throw new Error(`no watch job ${name}`);
      const on = def.queue === LOOK ? queues[LOOK] : queue;
      if (o.fresh && o.id) {
        const old = await on.getJob(o.id);
        if (old && ((await old.isCompleted()) || (await old.isFailed()))) await old.remove();
      }
      await add(on, def, data as never, {
        ...(o.id ? { jobId: o.id } : {}),
        ...(o.delayMs ? { delay: o.delayMs } : {}),
      });
    },
    cancel: async (id) => {
      const job = await queue.getJob(id);
      if (job && (await job.isDelayed())) await job.remove();
    },
    every: async (key, everyMs, name, data) => {
      const def = BY_NAME.get(name);
      if (!def) throw new Error(`no watch job ${name}`);
      const found = await queue.getJobScheduler(key);
      if (found?.every === everyMs) return;
      await queue.upsertJobScheduler(
        key,
        { every: everyMs },
        { name, data: def.schema.parse(data), opts: def.options },
      );
    },
    unschedule: async (key) => {
      await queue.removeJobScheduler(key);
    },
    next: async (key) => (await queue.getJobScheduler(key))?.next ?? null,
  };
}

// The sign-in checks the watches once scheduled, one per connector a watch read (`watch-signin`), are the connectors'
// keeper's now: any left in the queue from before are taken off; how many.
export async function retireSigninSchedulers(queue: Queue): Promise<number> {
  const old = (await queue.getJobSchedulers()).filter((s) => s.name === 'watch-signin');
  for (const s of old) if (s.key) await queue.removeJobScheduler(s.key);
  return old.length;
}

// A step's checkpoint: what it did so far kept on its job, so a step picked up again after a crash follows the same chat.
function checkpointOf(job: Job): engine.Checkpoint {
  return async (patch) => {
    await job.updateData({ ...(job.data as object), ...patch });
  };
}

// Waits out a usage limit: the job goes back to the queue until then, without using up a try.
async function later(job: Job, error: unknown): Promise<never> {
  if (error instanceof engine.Later && job.token) {
    await job.moveToDelayed(error.untilMs, job.token);
    throw new DelayedError('waiting out the usage limit');
  }
  throw error;
}

const step =
  <T>(fn: (data: T, job: Job) => Promise<void>) =>
  async (data: T, job: Job) => {
    try {
      await fn(data, job);
    } catch (error) {
      await later(job, error);
    }
  };

// The watch's two workers: its steps and checks, and the looks into claims on their own lane, one at a time, so a slow
// look never holds a check, a release poll or a merge.
export function watchWorkers(ctx: Ctx, d: engine.WatchDeps, connection: ConnectionOptions): Worker[] {
  const look = workerOf(
    LOOK,
    [
      handle(
        investigate,
        step((data, job) => engine.investigate(d, data, checkpointOf(job))),
      ),
    ],
    connection,
    { concurrency: 1 },
  );
  return [watchWorker(d, connection), look].map((w) => watched(ctx, d, w));
}

// A step out of tries is told to its watch; a worker's own errors are logged.
function watched(ctx: Ctx, d: engine.WatchDeps, worker: Worker): Worker {
  worker.on('failed', (job, error) => {
    ctx.log.warn(
      `watch job ${job?.name ?? '?'} ${job?.id ?? ''} failed (try ${job?.attemptsMade ?? 0}):`,
      error.message,
    );
    if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) {
      void engine.jobFailed(d, job.name, job.data as Record<string, unknown>, error.message).catch((e: unknown) => {
        ctx.log.error(`watch job ${job.name}: telling its watch it failed:`, e);
      });
    }
  });
  worker.on('error', (error) => {
    ctx.log.error('watch worker:', error);
  });
  return worker;
}

function watchWorker(d: engine.WatchDeps, connection: ConnectionOptions): Worker {
  return workerOf(
    WATCH,
    [
      handle(
        explore,
        step((data, job) => engine.explore(d, data, checkpointOf(job))),
      ),
      handle(validate, (data) => engine.validate(d, data)),
      handle(release, (data) => engine.release(d, data)),
      handle(
        check,
        step((data, job) => engine.check(d, data, checkpointOf(job))),
      ),
      handle(
        wake,
        step((data, job) => engine.wake(d, data, checkpointOf(job))),
      ),
      handle(
        fix,
        step((data, job) => engine.fix(d, data, checkpointOf(job))),
      ),
      handle(review, (data) => engine.review(d, data)),
      handle(merge, (data) => engine.merge(d, data)),
      handle(end, (data) => engine.end(d, data)),
      handle(signinFollow, (data) => engine.signinFollow(d, data, (ms) => idle(ms, d.stopped))),
    ],
    connection,
    // steps of the watches' own chats run side by side; one check at a time (they share a chat) always finds a slot
    { concurrency: STEP_SLOTS },
  );
}
