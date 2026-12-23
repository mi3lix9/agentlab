// Docket's reviews by the companion. The owner's agent works its Docket; when a card's pull request is ready for review
// it hands the PR over through the bridge (t3.handovers), and the companion reviews it like any other, as its GitHub
// App, then hands the verdict back (t3.handBack: done with approve | changes, its summary and link). Without a GitHub
// App, or when the review ends without publishing, it answers refused and the agent reviews in its own chat. Only
// reviews are handed over: a companion never merges as its App; merges run as the owner, in their own agent.
import { handle } from '@agentlab/platform/queue';
import { SECOND_MS, stamp } from '@agentlab/platform/utils/time';
import { DelayedError, type Job } from 'bullmq';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import { HANDOVERS_QUEUE, handoverJob, type HandoverData } from '@/features/reviews/jobs.ts';
import type { HandBack } from '@agentlab/core/bridge';
import type { z } from 'zod';
import { entryOfTask, queued } from './batch.ts';
import { jobs, log, machine, reviewOf, tasks } from './host.ts';
import { unqueue } from './join.ts';
import { latest } from './lookup.ts';
import { record } from './record.ts';
import { request } from './request.ts';

export const FOLLOW_EVERY_MS = 15 * SECOND_MS; // between looks at a handed-over review that is still going

// The job id of a hand-over: its own id, without ':'.
export function jobIdOf(id: string): string {
  return `handover-${id}`.replace(/[^\w.-]/g, '-');
}

// The poll scheduler's run: one job per hand-over the agent has waiting (queueing one again is a no-op); one the run
// withdrew (its owner stopped the run) has its review stopped, settled as stopped, never failed.
export async function tick(): Promise<void> {
  for (const { state, ...item } of await t3.handovers()) {
    if (state === 'withdrawn') await withdrawn(item);
    else await jobs.enqueue(handoverJob, item, { jobId: jobIdOf(item.id) });
  }
}

// The review of a hand-over the run withdrew: dropped while it waits to start (with the job that follows it), stopped
// while it runs (its follow job then sees it stopped and ends).
export async function withdrawn(item: HandoverData): Promise<void> {
  const pr = `${item.repo}#${item.number}`;
  if (await unqueue(pr, 'Withdrawn: the Docket run no longer wants it')) {
    if (!jobs.queues().length) return;
    await jobs
      .queue(HANDOVERS_QUEUE)
      .remove(jobIdOf(item.id))
      .catch((error: unknown) => {
        log.warn('docket hand-over job not removed:', item.id, String(error));
      });
    return;
  }
  const [, task] = latest(pr);
  if (!task || !machine.running(task)) return;
  const why = await tasks.stopByOwner(task);
  if (why) log.warn('docket review not stopped:', item.id, why);
}

function verdictOf(r: ReturnType<typeof reviewOf>) {
  const c = r.counts;
  const changes = Boolean(c && (c.blocking || c.open_blocking));
  return {
    verdict: changes ? ('changes' as const) : ('approve' as const),
    summary: r.summary ?? '',
    url: r.url ?? '',
    findings: c ? c.findings + c.open : 0, // blocking or not: the run fixes each
  };
}

// Ask for the review (the one request every source makes); -> when it was asked (the review to wait for starts then or
// later), the problem, or `kept`: a head the companion already reviewed and published, whose verdict is handed back and
// no new review starts (the owner asking for one in chat or on the hub still gets it).
export async function take(item: HandoverData): Promise<{ asked: string } | { problem: string } | { kept: true }> {
  const asked = stamp();
  const { decision } = await request({
    pr: { repo: item.repo, number: item.number },
    via: 'docket',
    handover: item.id,
  });
  if (decision.kind !== 'refuse') return { asked };
  if (decision.why === 'same_head') return { kept: true };
  if (decision.why !== 'already_going') return { problem: decision.text };
  const [, running] = latest(`${item.repo}#${item.number}`);
  return { asked: running && machine.running(running) ? running.start : asked }; // that review counts
}

// Hand the kept review's verdict back.
async function handKept(item: HandoverData): Promise<void> {
  const [k, task] = latest(`${item.repo}#${item.number}`);
  const r = task ? reviewOf(task) : {};
  log.info('docket hand-over of an unchanged head, its review kept:', item.id, r.published);
  await answer(k ?? '', { id: item.id, state: 'done', ...verdictOf(r), head: r.published ?? '' });
}

// Hand an answer back to Docket and record it on the review it answers.
async function answer(k: string, back: z.input<typeof HandBack>): Promise<void> {
  await t3.handBack(back);
  if (!k) return;
  record(k, 'handed_back', `Handed ${back.state} back to Docket`, {
    actor: 'docket',
    outcome: back.state === 'done' ? back.summary : back.problem,
    ok: back.state === 'done',
    data: { handover: back.id },
  });
}

// Hand the review's verdict back once it ended; false while it is queued or running, or only an older one ended.
export async function follow(item: HandoverData, asked: string): Promise<boolean> {
  const pr = `${item.repo}#${item.number}`;
  const [k, task] = latest(pr);
  if (!task || queued(pr) || machine.running(task) || task.start < asked) return false;
  const r = reviewOf(task);
  // the newer review is no longer queued and left no task: it never ran, and nobody stopped this one by hand
  if (!r.published && entryOfTask(k)?.replaced_by) {
    await answer(k, { id: item.id, state: 'refused', problem: 'the newer review that replaced it did not run' });
    return true;
  }
  if (!r.published && machine.outcome(task) === 'stopped') {
    await answer(k, { id: item.id, state: 'withdrawn', problem: 'the owner stopped the review' });
    return true;
  }
  if (!r.published) {
    const problem = `the review ended without publishing (${machine.outcome(task)})`;
    await answer(k, { id: item.id, state: 'refused', problem });
    return true;
  }
  await answer(k, { id: item.id, state: 'done', ...verdictOf(r), head: r.published });
  return true;
}

async function run(data: HandoverData, job: Job): Promise<void> {
  let asked = data.asked;
  if (!asked) {
    // a companion that never gets here leaves it to the agent after a few minutes; one the run withdrew meanwhile
    // (stopped, failed) is not reviewed at all
    if (!(await t3.takeHandover(data.id))) {
      log.info('docket hand-over no longer wanted:', data.id);
      return;
    }
    const took = await take(data);
    if ('kept' in took) {
      await handKept(data);
      return;
    }
    if ('problem' in took) {
      log.info('docket review refused:', data.id, took.problem);
      await t3.handBack({ id: data.id, state: 'refused', problem: took.problem.slice(0, 2000) });
      return;
    }
    asked = took.asked;
    await job.updateData({ ...data, asked });
  }
  if (await follow(data, asked)) return;
  if (jobs.queues().length && job.token) {
    // look again later, without using up a try
    await job.moveToDelayed(Date.now() + FOLLOW_EVERY_MS, job.token);
    throw new DelayedError('the review is still going');
  }
}

export const handoverHandler = handle(handoverJob, run);
