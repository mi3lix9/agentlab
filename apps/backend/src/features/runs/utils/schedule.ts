// A Docket run's tick and effects jobs: one per run (and lane) under its id.
import type { Queue } from 'bullmq';
import type { z } from 'zod';
import { add, delayUntil, type JobDef } from '@agentlab/platform/queue';

// Runs asked for again while they ran (kicked).
const kicked = new Set<string>();

// A run's tick or effects job asked for again while it ran (kicked) runs once more at once; else at `at`, if anything.
export async function again(id: string | undefined, at: number | undefined, why: string): Promise<void> {
  if (id && kicked.delete(id)) await delayUntil(Date.now(), why);
  else if (at !== undefined) await delayUntil(at, why);
}

// One job per run (and lane) under its id: a kick brings a delayed one forward, marks a running one to run again, and
// adds one that is not there (or is done).
export async function schedule<S extends z.ZodType>(
  queue: Queue,
  def: JobDef<S>,
  id: string,
  data: z.input<S>,
  delayMs: number,
): Promise<void> {
  const job = await queue.getJob(id);
  const state = job ? await job.getState() : 'unknown';
  if (job && state === 'active') {
    if (delayMs === 0) kicked.add(id);
    return;
  }
  if (job && state === 'delayed') {
    if (delayMs === 0) await job.promote();
    else if (job.delay + job.timestamp > Date.now() + delayMs) await job.changeDelay(delayMs);
    return;
  }
  if (job && (state === 'waiting' || state === 'prioritized' || state === 'waiting-children')) return;
  if (job) await job.remove().catch(() => undefined); // done or failed: a fresh one takes its id
  await add(queue, def, data, { jobId: id, delay: delayMs });
}
