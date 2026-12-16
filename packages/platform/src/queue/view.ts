// A job as UIs see it (contracts' JobView), read live from the queue: cards never keep a copy of a job's state.
import { ACTIONS_BY_STATE, type JobLink, type JobState, type JobView } from '@agentlab/core/jobs';
import type { Job, JobType, Queue } from 'bullmq';
import {
  auditOf,
  cancelledJob,
  cancelledJobs,
  nextTry,
  pausedJob,
  pausedJobs,
  type Cancelled,
  type Paused,
} from './control.ts';
import { reasonText } from './stalled.ts';

// BullMQ's state -> ours: 'retrying' is a delayed job with a failed try behind it.
export function stateOf(bull: string, attemptsMade: number): JobState {
  switch (bull) {
    case 'active':
    case 'failed':
    case 'completed':
      return bull;
    case 'delayed':
      return attemptsMade > 0 ? 'retrying' : 'delayed';
    default:
      return 'waiting'; // waiting, prioritized, waiting-children, and a job between lists
  }
}

function progressOf(progress: unknown): JobView['progress'] {
  if (typeof progress === 'number') return progress;
  if (typeof progress === 'object' && progress !== null) return progress as Record<string, unknown>;
  return null;
}

// What a person did to the job, when the caller read it already (a listing reads all at once).
export interface Marks {
  cancelled?: Cancelled | undefined;
  paused?: Paused | undefined;
}

// What a job is, in words, and the link to what it is for (its definition's: jobs.ts describe).
export interface Named {
  title: string;
  link?: JobLink;
}

// A schedule's own run (its scheduler added it), not a job anyone queued.
export function scheduleOf(job: Job): string | undefined {
  return job.repeatJobKey ?? undefined;
}

export async function viewOf(
  queue: Queue,
  read: Job,
  named: string | Named,
  marks?: Marks,
  withAudit = false,
): Promise<JobView> {
  const { title, link } = typeof named === 'string' ? { title: named, link: undefined } : named;
  const schedule = scheduleOf(read);
  const id = read.id ?? '';
  const bull = await read.getState();
  // it ended after its fields were read: read them again, so its state and its reason agree
  const job =
    (bull === 'failed' || bull === 'completed') && !read.finishedOn ? ((await queue.getJob(id)) ?? read) : read;
  const { cancelled, paused } = marks ?? {
    cancelled: await cancelledJob(queue, id),
    paused: await pausedJob(queue, id),
  };
  let state = stateOf(bull, job.attemptsMade);
  // a cancelled job its worker still runs is cancelling: cancelled only once BullMQ shows it left the worker
  if (cancelled) state = bull === 'active' ? 'cancelling' : 'cancelled';
  else if (paused && (state === 'waiting' || state === 'delayed' || state === 'retrying')) state = 'paused';
  const audit = withAudit || state === 'delayed' || state === 'retrying' ? await auditOf(queue, id) : [];
  const last = audit.at(-1); // a wait is said while nothing else happened to the job since
  const why =
    state === 'paused'
      ? `paused by ${paused?.by ?? 'a person'}`
      : state === 'cancelling'
        ? `cancelled by ${cancelled?.by ?? 'a person'}`
        : state === 'delayed' && last?.what === 'Waiting'
          ? (last.why ?? null)
          : null;
  const over = state === 'cancelled' ? cancelled : undefined;
  return {
    queue: queue.name,
    id,
    name: job.name,
    title,
    ...(link ? { link } : {}),
    ...(schedule ? { schedule } : {}),
    state,
    actions: [...ACTIONS_BY_STATE[state]],
    attempt: job.attemptsMade,
    attempts: job.opts.attempts ?? 1,
    nextTryAt: state === 'delayed' || state === 'retrying' ? await nextTry(queue, id) : null,
    failedReason: over ? `Cancelled by ${over.by}` : cancelled ? null : reasonText(job.failedReason),
    progress: progressOf(job.progress),
    createdAt: job.timestamp,
    startedAt: job.processedOn ?? null,
    finishedAt: over ? over.at : cancelled ? null : (job.finishedOn ?? null),
    why,
    ...(withAudit ? { audit } : {}),
  };
}

// A cancelled job whose job has gone (cancelled in line, or removed once it stopped): its record.
export function cancelledView(queue: Queue, id: string, c: Cancelled): JobView {
  return {
    ...c.view,
    queue: queue.name,
    id,
    state: 'cancelled',
    actions: [],
    nextTryAt: null,
    failedReason: `Cancelled by ${c.by}`,
    finishedAt: c.at,
    why: null,
  };
}

export const LIMIT = 200; // per queue and state: a UI shows the latest, never thousands
const BULL: Record<JobState, JobType[]> = {
  waiting: ['waiting', 'prioritized', 'waiting-children'],
  paused: ['waiting', 'prioritized', 'delayed'],
  delayed: ['delayed'],
  retrying: ['delayed'],
  active: ['active'],
  cancelling: ['active'],
  failed: ['failed'],
  cancelled: ['failed'],
  completed: ['completed'],
};
const ALL: JobType[] = ['waiting', 'prioritized', 'waiting-children', 'delayed', 'active', 'failed', 'completed'];

// A schedule's run that only says it will run, or that it ran fine: its schedule shows that (next, last run).
const SCHEDULE_SAYS: ReadonlySet<JobState> = new Set(['waiting', 'delayed', 'completed']);

// A queue's jobs as UIs see them (only those in `state`), cancelled ones that have gone included; a schedule's runs
// only while they run or once they failed.
export async function listJobs(
  queue: Queue,
  describe: (job: Job) => string | Named,
  state?: JobState,
): Promise<JobView[]> {
  const [cancelled, paused] = await Promise.all([cancelledJobs(queue), pausedJobs(queue)]);
  const out: JobView[] = [];
  const seen = new Set<string>();
  for (const job of await queue.getJobs(state ? BULL[state] : ALL, 0, LIMIT - 1)) {
    const id = job.id ?? '';
    if (seen.has(id)) continue; // a job that moved between lists while they were read
    seen.add(id);
    const view = await viewOf(queue, job, describe(job), { cancelled: cancelled.get(id), paused: paused.get(id) });
    if (view.schedule && SCHEDULE_SAYS.has(view.state)) continue;
    out.push(view);
  }
  if (!state || state === 'cancelled') {
    for (const [id, c] of cancelled) if (!seen.has(id)) out.push(cancelledView(queue, id, c));
  }
  return state ? out.filter((v) => v.state === state) : out;
}

// One job with its whole record and log; a cancelled one that has gone, from its record.
export async function oneJob(
  queue: Queue,
  id: string,
  describe: (job: Job) => string | Named,
): Promise<{ job: JobView; log: string[] } | undefined> {
  const job = await queue.getJob(id);
  if (!job) {
    const c = await cancelledJob(queue, id);
    return c ? { job: { ...cancelledView(queue, id, c), audit: await auditOf(queue, id) }, log: [] } : undefined;
  }
  const { logs } = await queue.getJobLogs(id, -100, -1);
  return { job: await viewOf(queue, job, describe(job), undefined, true), log: logs };
}
