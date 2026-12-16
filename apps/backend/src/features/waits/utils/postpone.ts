// A resume job that can't tell yet whether its chat is still stopped asks again after the next scan.
import { DelayedError, type Job } from 'bullmq';
import { SCAN_MS } from './delay.ts';

// Back to delayed until the next scan, keeping its tries (BullMQ's DelayedError: no attempt is used).
export async function postpone(job: Job): Promise<never> {
  await job.moveToDelayed(Date.now() + SCAN_MS, job.token);
  throw new DelayedError();
}
