// The reviews queue's jobs, as the rest of the review code reads and queues them: what a review's job says, the ids and data
// of its jobs, and queueing one (in a running batch, a child of the batch's job).
import { addFlow } from '@agentlab/platform/queue/flow';
import { nextTry, reasonText, stateOf } from '@agentlab/platform/queue';
import { errorText } from '@agentlab/platform/utils/text';
import type { Queue } from 'bullmq';
import type { z } from 'zod';
import type { Origin, ReviewBatch, ReviewEntry } from './shapes.ts';
import { batchJob, BatchData, reviewJob, ReviewData, REVIEWS_QUEUE } from '@/features/reviews/jobs.ts';
import { batch, notStarted, run } from './batch.ts';
import { jobs, log } from './host.ts';
import type { Queued } from './read.ts';

// --- what a review's job says -------------------------------------------------------------------------------------

export type JobLook = 'waiting' | 'active' | 'retrying' | 'failed' | 'completed' | 'gone';

export interface JobState {
  state: JobLook;
  ahead: number; // reviews waiting before it
  nextTryAt: number | null; // epoch ms, while retrying
  reason: string; // its last failure
}

export function onQueue(): boolean {
  return jobs.queues().length > 0;
}

export function reviewsQueue(): Queue {
  return jobs.queue(REVIEWS_QUEUE);
}

// A review job's state, read from the queue (inline, in tests: from the runs so far, waiting until it ran).
export async function jobState(e: ReviewEntry): Promise<JobState> {
  const id = e.job ?? '';
  if (!onQueue()) {
    const ran = jobs.inlineRuns().find((r) => r.id === id);
    if (ran) return { state: ran.error ? 'failed' : 'completed', ahead: 0, nextTryAt: null, reason: ran.error };
    const before = run().slice(0, run().indexOf(e));
    const ahead = before.filter((x) => notStarted(x) && !jobs.inlineRuns().some((r) => r.id === x.job));
    return { state: id ? 'waiting' : 'gone', ahead: ahead.length, nextTryAt: null, reason: '' };
  }
  const q = reviewsQueue();
  const job = id ? await q.getJob(id) : undefined;
  if (!job) return { state: 'gone', ahead: 0, nextTryAt: null, reason: '' };
  const bull = await job.getState();
  const reason = reasonText(job.failedReason) ?? '';
  const state = stateOf(bull, job.attemptsMade);
  if (state === 'delayed' || state === 'retrying') {
    const at = await nextTry(q, id);
    return { state: state === 'retrying' ? 'retrying' : 'waiting', ahead: 0, nextTryAt: at, reason };
  }
  if (state === 'active' || state === 'failed' || state === 'completed')
    return { state, ahead: 0, nextTryAt: null, reason };
  const waiting = (await q.getWaiting(0, -1)).filter((j) => j.name === reviewJob.name && j.timestamp < job.timestamp);
  return { state: 'waiting', ahead: waiting.length, nextTryAt: null, reason };
}

// A job id from a review's request: one per asking message (else per `at`: the hub's request time), never ':'.
export function jobIdFor(item: Queued, at = String(Date.now())): string {
  return `review-${item.repo}-${item.number}-${item.origin?.trigger_ts ?? at}`.replace(/[^\w.-]/g, '-');
}

// The batch job's id: from the first review job of the batch.
export function batchIdOf(b: ReviewBatch): string {
  const first = (b.prs ?? []).find((e) => e.job)?.job ?? `old-${b.card ?? 'card'}`;
  return `batch-${first}`.replace(/[^\w.-]/g, '-');
}

export function dataOf(e: ReviewEntry, origin: Origin | null): z.input<typeof ReviewData> {
  const id = e.id ?? '';
  const at = id.lastIndexOf('#');
  return { id, repo: id.slice(0, at), number: Number(id.slice(at + 1)), origin };
}

export const origins = new Map<string, Origin | null>(); // job id -> where its review was asked, until the job is queued

// Queue the entry's review job: in a running batch, a child of the batch's job.
export async function enqueue(e: ReviewEntry): Promise<void> {
  const id = e.job ?? '';
  const data = dataOf(e, origins.get(id) ?? null);
  origins.delete(id);
  const b = batch();
  const opts = { jobId: id, ignoreDependencyOnFailure: true };
  if (!onQueue() || !b) {
    await jobs.enqueue(reviewJob, data, opts);
    return;
  }
  const q = reviewsQueue();
  const parent = batchIdOf(b);
  if ((b.prs ?? []).find((x) => x.job) === e) {
    await addFlow(q.opts.connection, {
      name: batchJob.name,
      queueName: q.name,
      data: BatchData.parse({ first: id }),
      opts: { ...batchJob.options, jobId: parent },
      children: [
        {
          name: reviewJob.name,
          queueName: q.name,
          data: ReviewData.parse(data),
          opts: { ...reviewJob.options, ...opts },
        },
      ],
    });
    return;
  }
  try {
    await jobs.enqueue(reviewJob, data, { ...opts, parent: { id: parent, queue: q.qualifiedName } });
  } catch (error) {
    log.warn(`${id}: not in its batch's flow (${errorText(error)})`); // a batch from before the flows
    await jobs.enqueue(reviewJob, data, opts);
  }
}

// The batch's end: once every review in it ended, its report job runs (queued again, it is a no-op).
export async function enqueueBatchEnd(b: ReviewBatch): Promise<void> {
  await jobs.enqueue(batchJob, { first: batchIdOf(b) }, { jobId: batchIdOf(b) });
}
