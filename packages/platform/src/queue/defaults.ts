// How every job retries and is kept, and how a worker notices a job whose worker died. A job that must not repeat says
// so in its own definition, with why.
import type { DefaultJobOptions, WorkerOptions } from 'bullmq';
import { DAY_MS, SECOND_MS } from '../utils/time.ts';

export const JOB_DEFAULTS = {
  attempts: 8,
  backoff: { type: 'exponential', delay: 15_000 }, // 15 s, 30 s, 1 min ... about an hour in all
  removeOnComplete: { age: (7 * DAY_MS) / SECOND_MS, count: 1000 }, // BullMQ's age is in seconds
  removeOnFail: false, // a failed job stays, with its reason, until it is retried or dismissed
} satisfies DefaultJobOptions;

export const WORKER_DEFAULTS = {
  lockDuration: 60_000, // renewed while the worker lives
  stalledInterval: 30_000, // how often a lost lock is looked for
  maxStalledCount: 2, // picked up again twice, then failed as stalled
} satisfies Partial<WorkerOptions>;

// How long a stopping worker lets a job run on before it puts the job back in line (stop timeouts allow for it).
export const RELEASE_AFTER_MS = 5_000;
