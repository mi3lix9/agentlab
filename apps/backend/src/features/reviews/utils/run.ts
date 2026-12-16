// What the reviews queue runs: a `review` job (its start retried with backoff, a restarted job continuing the chat it
// started) holds one of the queue's slots until the review ends, and the batch's one "All N reviews done" is its
// `review-batch` job, the parent of the batch's review jobs (a flow). The jobs themselves are in queue.ts; whether one
// may start now is the gate's (request.ts startGate).
import { delayUntil, handle, idle, type Resume } from '@agentlab/platform/queue';
import { errorText } from '@agentlab/platform/utils/text';
import { MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { DelayedError, UnrecoverableError, type Job } from 'bullmq';
import type { z } from 'zod';
import { GitHubError } from '@/features/github/index.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import type { ReviewEntry } from './shapes.ts';
import { batchJob, reviewJob, type BatchData, type ReviewData } from '@/features/reviews/jobs.ts';
import { batch, keepEnded, notStarted, run, verdictOf } from './batch.ts';
import { finished } from './view.ts';
import { finish, wrapUp } from './finish.ts';
import { HOLD_JOB_TEXT, OFF } from './gate.ts';
import { COMP, config, log, machine, save, state, taskOf } from './host.ts';
import { resume } from './lifecycle.ts';
import { openChat, PrNotOpenError, ReviewsOffError, StartFailedError } from './open.ts';
import { batchIdOf, jobState, onQueue, reviewsQueue } from './queue.ts';
import type { Queued } from './read.ts';
import { adopt, barredEntry, requeue, startGate } from './request.ts';

// The entry a review job runs, in the current batch.
function entryOf(jobId: string): ReviewEntry | null {
  return run().findLast((e) => e.job === jobId) ?? null;
}

// A start that failed for a passing reason (T3, GitHub or the network down) is tried again.
export function passing(error: unknown): boolean {
  return (
    error instanceof StartFailedError ||
    (error instanceof GitHubError && error.status >= 500) ||
    (error instanceof Error && ['TypeError', 'TimeoutError', 'AbortError'].includes(error.name))
  );
}

// Run again in `waitMs` without using up a try (the queue), or leave it waiting (inline).
async function later_(job: Job, waitMs: number, why: string): Promise<never> {
  if (onQueue() && job.token) {
    await job.moveToDelayed(Date.now() + waitMs, job.token);
    throw new DelayedError(why);
  }
  throw new Error(why);
}

// The Reviews switch is off: a review not started ends stopped, and whoever asked for it hears so (finish).
async function declined(e: ReviewEntry): Promise<string> {
  await finish(e, 'stopped', OFF);
  return 'stopped';
}

// The PR closed before its review started: the review ends stopped (whoever asked for it hears why), not failed, and its
// job completes, so nothing lands in Needs you.
async function notOpen(e: ReviewEntry, error: PrNotOpenError): Promise<string> {
  await finish(e, 'stopped', `${error.message}.`);
  return 'stopped';
}

// The Reviews switch went off with reviews still queued: each one not started ends at once, its job gone, rather than
// when its turn in the queue comes. One whose job is starting now ends itself in `runReview`.
export async function declineQueued(): Promise<void> {
  if (config.reviewsOn()) return;
  for (const e of run()) {
    if (!notStarted(e) || !barredEntry(e)) continue;
    if (onQueue() && e.job) {
      const job = await reviewsQueue().getJob(e.job);
      if (job && (await job.isActive())) continue;
      await job?.remove();
    }
    await declined(e);
  }
}

// The review job: open the chat (or follow the one a run before this opened), then hold the slot until the review
// ended. Inline (tests) it returns once the chat is open: the pass follows it either way.
export async function runReview(data: z.output<typeof ReviewData>, job: Job, cancelled: AbortSignal): Promise<string> {
  const id = job.id ?? '';
  cancelled.addEventListener('abort', () => void stopCancelled(id, job, String(cancelled.reason)));
  const item: Queued = { id: data.id, repo: data.repo, number: data.number, origin: data.origin };
  if (!data.task) {
    let e = entryOf(id);
    if (!e || verdictOf(e)) e = await adopt(item, id); // retried after it failed, or its batch ended
    const decision = await startGate(e, id);
    if (decision.kind === 'refuse') return declined(e);
    if (decision.kind === 'hold') await later_(job, decision.retryMs, HOLD_JOB_TEXT[decision.why] ?? decision.why);
    try {
      const k = await openChat(item, e, id);
      await job.updateData({ ...data, task: k });
    } catch (error) {
      if (error instanceof ReviewsOffError) return declined(e);
      if (error instanceof PrNotOpenError) return notOpen(e, error);
      const why = errorText(error);
      const last = !passing(error) || job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      if (!last) {
        log.warn(`review start failed (try ${job.attemptsMade + 1}), trying again:`, data.id, why);
        throw error;
      }
      log.warn('review start failed:', data.id, why);
      await finish(e, 'failed', `Couldn't start: ${why.slice(0, 200)}`);
      COMP.event('failed', `Could not review ${data.id}`, { detail: why.slice(0, 300), ok: false });
      throw passing(error) ? error : new UnrecoverableError(why);
    }
  }
  if (!onQueue()) return 'started';
  for (;;) {
    const x = entryOf(id);
    const v = x ? verdictOf(x) : 'gone';
    if (v) return v;
    // a review paused on a limit or a sign-in keeps its slot: its chat is woken outside this queue, so a freed slot would
    // let another review start beside the resumed ones
    if (x?.state === 'waiting' && x.wait?.why === 'owner_answer')
      await delayUntil(Date.now() + LOOK_AGAIN_MS, 'an answer');
    await idle(config.POLL_MS);
  }
}

// The owner cancelled the review's job: its chat stops and the review ends, saying who stopped it; stopped only once
// T3's database shows the chat settled, else failed with its chat still running.
async function stopCancelled(id: string, job: Job, by: string): Promise<void> {
  try {
    const task = taskOf((job.data as { task?: string }).task ?? '');
    let why = '';
    if (task?.thread) {
      machine.stopSent(task); // the interrupt this causes is no restart's cut
      const res = await t3.stop(task.thread);
      if (!res.ok) why = `T3 refused the stop (${t3.replyText(res).slice(0, 200)})`;
      else if (!(await t3.settles(task.thread)))
        why = `T3 still shows it running after ${t3.SETTLE_WAIT_MS / SECOND_MS} s`;
    }
    const e = entryOf(id);
    if (e && !verdictOf(e) && why)
      await finish(e, 'failed', `Cancelled by ${by}, but ${why}: stop it in T3`, '', null, by);
    else if (e && !verdictOf(e)) await finish(e, 'stopped', `Cancelled by ${by}`, '', null, by);
  } catch (error) {
    log.warn('stopping a cancelled review:', id, errorText(error));
  }
}

const LOOK_AGAIN_MS = MINUTE_MS; // between looks at a review that waits on the owner

// What a review job has left to do once its worker went away (a restart, a crash): the review's chat runs in the agent and
// the companion's pass follows it, so a job that opened its chat only holds the review's slot until it ends, and its
// run again picks that up (a review that ended meanwhile completes it, never posting again): no restart counts against
// it. One that has not opened its chat starts over, and the chat's start is keyed by the job's id, so it is never
// opened twice. The pick-up is recorded on the review.
export function resumeReview(data: z.output<typeof ReviewData>, job?: Job): Resume {
  const how: Resume = !data.task ? 'again' : taskOf(data.task) ? 'continues' : 'lost';
  const e = entryOf(job?.id ?? '');
  if (e)
    resume(
      e,
      how === 'again' ? 'its start begins again' : how === 'continues' ? 'its chat carries on' : 'its chat is gone',
    );
  return how;
}

// The batch's end, once every review in it ended (its children ran) and no stack has more to come.
export async function runBatch(_data: z.output<typeof BatchData>, job: Job): Promise<void> {
  const b = batch();
  if (!b || batchIdOf(b) !== job.id) return; // that batch already ended
  if (!finished(b)) {
    if (onQueue()) await later_(job, 5, 'reviews joined the batch after it was done');
    return;
  }
  await wrapUp(b);
  keepEnded(b);
  delete state.review_batch;
  save();
}

export const reviewHandlers = [handle(reviewJob, runReview, resumeReview), handle(batchJob, runBatch)];

// A batch entry not started whose job is gone (or that never had one: queued by the Python companion) goes back in
// line: nothing else would ever start it.
export async function requeueLost(): Promise<void> {
  const entries = [...run()];
  for (const e of entries) {
    if (!notStarted(e)) continue;
    if (e.job && (await jobState(e)).state !== 'gone') continue;
    await requeue(e);
  }
}
