// A job that failed only because its worker kept going away (restarts, crashes, an out-of-memory kill) while it ran: said in
// plain words, and put back in line by itself when its work can go on, with a fresh stall count: on start for those that
// failed before it, and the moment BullMQ fails one while the worker lives (a lost lock is only noticed a minute after the
// restart, long after the start's look).
import type { Job, Queue } from 'bullmq';
import { DAY_MS } from '../utils/time.ts';

export const STALLED = 'job stalled more than allowable limit'; // BullMQ's reason
export const STALLED_SAID = 'Stopped by a restart while it ran';

const RECOVERED = 'agentlab-recovered'; // a field on the job: how many times it was retried by itself

// A failure's reason as UIs say it.
export function reasonText(reason: string | null | undefined): string | null {
  if (!reason) return null;
  return reason === STALLED ? STALLED_SAID : reason;
}

export function failedStalled(job: Job): boolean {
  return job.failedReason === STALLED;
}

// What a job whose worker went away has left to do:
//  - `continues`: its work runs elsewhere (a T3 turn the agent runs, a chat it opened) and the job only waits for it, so a
//    restart is never a failure of the job: it goes back in line however often its worker went away;
//  - `again`: it starts over from its own checkpoints, as many times as it has attempts (a stall is never a try of its
//    own, but a job that takes its worker down every time still ends failed);
//  - `lost`: what it was about is gone, so it stays failed.
export type Resume = 'continues' | 'again' | 'lost';
export type Resumable = (job: Job) => Resume | Promise<Resume>;

// A failed job back in line; its stall count starts again (BullMQ keeps it, so one more restart would fail it again).
export async function retryFailed(queue: Queue, job: Job): Promise<void> {
  const client = await queue.backend.client;
  await client.hdel(queue.toKey(job.id ?? ''), 'stc');
  await job.retry('failed');
}

export const RECOVER_WITHIN_MS = 2 * DAY_MS; // an older failure is the owner's to retry, never ours

// One job that failed as stalled, back in line when `resume` says its work can go on. -> whether it was.
export async function recoverJob(queue: Queue, job: Job, resume: Resumable): Promise<boolean> {
  if (!failedStalled(job) || !job.id) return false;
  const how = await resume(job);
  if (how === 'lost') return false;
  if (how === 'again') {
    const client = await queue.backend.client;
    const key = queue.toKey(job.id);
    const recovered = Number(await client.hget(key, RECOVERED)); // a marker from before this count is a time: past any
    if (recovered >= (job.opts.attempts ?? 1)) return false;
    await client.hset(key, { [RECOVERED]: recovered + 1 });
  }
  await retryFailed(queue, job);
  return true;
}

// On start: each job that failed only as stalled lately and whose work `resume` says can go on is put back in line (see
// Resume for how often). -> the ids retried.
export async function recoverStalled(
  queue: Queue,
  resume: Resumable = () => 'again',
  now = Date.now(),
): Promise<string[]> {
  const retried: string[] = [];
  for (const job of await queue.getFailed(0, -1)) {
    if (!failedStalled(job) || now - (job.finishedOn ?? 0) > RECOVER_WITHIN_MS) continue;
    if (await recoverJob(queue, job, resume)) retried.push(job.id ?? '');
  }
  return retried;
}
