// A stack's background jobs as every UI sees them, and the controls on them: each stack's API serves these calls from
// its own queues, and the hub proxies them per person. Cards are drawn from this view, never from a copy of it.
import { z } from 'zod';
import { call, Done } from './rpc.ts';

// retrying: waiting for its next try after a failed one; failed: out of tries (or not worth one), with its reason;
// paused: held by a person until they resume it; cancelling: a person cancelled it while it ran, and its worker has not
// stopped it yet; cancelled: stopped by a person (it left its worker, or never ran), never run again
export const JOB_STATES = [
  'waiting',
  'paused',
  'delayed',
  'active',
  'cancelling',
  'retrying',
  'failed',
  'cancelled',
  'completed',
] as const;
export const JobState = z.enum(JOB_STATES);
export type JobState = z.infer<typeof JobState>;

export const JOB_ACTIONS = ['cancel', 'pause', 'resume', 'run-now', 'retry', 'dismiss'] as const;
export const JobAction = z.enum(JOB_ACTIONS);
export type JobAction = z.infer<typeof JobAction>;

// What was done to a job, a queue or a schedule: by a person (their email), or by agentlab itself ('agentlab').
export const AuditEntry = z.object({
  at: z.number(), // epoch ms
  by: z.string(),
  what: z.string(), // in words: "Cancelled", "Paused the queue", "Waiting"
  why: z.string().optional(), // what it waits on: "the usage limit"
});
export type AuditEntry = z.infer<typeof AuditEntry>;

// What a job is for, as a link: a page (href), or a T3 chat (thread), which the hub makes a link into its agent's T3.
export const JobLink = z.object({
  label: z.string(), // what it opens: "T3 chat", "acme/app#12", "ENG-12"
  href: z.string().optional(),
  thread: z.string().optional(),
});
export type JobLink = z.infer<typeof JobLink>;

export const JobView = z.object({
  queue: z.string(),
  id: z.string(),
  name: z.string(),
  title: z.string(), // what it is, in words (the job's own, from its definition)
  link: JobLink.optional(),
  schedule: z.string().optional(), // the schedule that added it
  state: JobState,
  actions: z.array(JobAction).optional(), // ACTIONS_BY_STATE of its state: what its owner may do to it
  attempt: z.number().int(), // tries made so far
  attempts: z.number().int(), // tries it gets
  nextTryAt: z.number().nullable(), // epoch ms, when delayed or retrying
  failedReason: z.string().nullable(), // the last try's error, or who cancelled it
  progress: z.union([z.number(), z.record(z.string(), z.unknown())]).nullable(),
  createdAt: z.number(),
  startedAt: z.number().nullable().optional(), // epoch ms its current try began
  finishedAt: z.number().nullable(),
  why: z.string().nullable().optional(), // what a delayed or paused job waits on: "usage limit", "paused by x"
  audit: z.array(AuditEntry).optional(), // newest last
});
export type JobView = z.infer<typeof JobView>;

export const QueueView = z.object({
  name: z.string(),
  paused: z.boolean(),
  counts: z.record(z.string(), z.number()), // per JobState
  audit: z.array(AuditEntry),
});
export type QueueView = z.infer<typeof QueueView>;

// A schedule's last run that ended: when, and whether it worked (its error if not).
export const ScheduleRun = z.object({ at: z.number(), ok: z.boolean(), reason: z.string().nullable() });
export type ScheduleRun = z.infer<typeof ScheduleRun>;

// A repeating job: when it runs (a cron pattern or every so many ms), next, and how its last run went.
export const ScheduleView = z.object({
  queue: z.string(),
  name: z.string(),
  title: z.string().optional(), // what it does, in words (its job's title)
  job: z.string(), // the job it adds
  last: ScheduleRun.nullable().optional(),
  pattern: z.string().nullable(),
  every: z.number().nullable(),
  tz: z.string().nullable(),
  next: z.number().nullable(), // epoch ms; null while paused
  paused: z.boolean(),
});
export type ScheduleView = z.infer<typeof ScheduleView>;

// What a person may do to a job in each state, the likeliest first; the queue's controls refuse the rest.
export const ACTIONS_BY_STATE = {
  active: ['cancel'],
  waiting: ['pause', 'cancel'],
  paused: ['resume', 'cancel'],
  delayed: ['run-now', 'pause', 'cancel'],
  retrying: ['run-now', 'cancel'],
  failed: ['retry', 'dismiss'],
  cancelling: [],
  completed: [],
  cancelled: [],
} as const satisfies Record<JobState, readonly JobAction[]>;

export const JobRef = z.object({ queue: z.string().min(1), id: z.string().min(1) });
export type JobRef = z.infer<typeof JobRef>;

const By = z.string().min(1); // who asked: the person's email, as the hub knows them

export const BulkResult = z.object({
  results: z.array(JobRef.extend({ ok: z.boolean(), error: z.string().optional() })),
});
export type BulkResult = z.infer<typeof BulkResult>;

export const jobs = {
  list: call({
    method: 'GET',
    path: '/api/jobs',
    input: z.object({ queue: z.string().optional(), state: JobState.optional() }),
    output: z.object({ jobs: z.array(JobView) }),
  }),
  // one job with its whole audit trail and its log lines
  get: call({
    method: 'GET',
    path: '/api/jobs/one',
    input: JobRef,
    output: z.object({ job: JobView, log: z.array(z.string()) }),
  }),
  // the stack's queues (paused or not, counts) and its schedules
  queues: call({
    method: 'GET',
    path: '/api/jobs/queues',
    input: z.object({}),
    output: z.object({ queues: z.array(QueueView), schedules: z.array(ScheduleView) }),
  }),
  act: call({
    method: 'POST',
    path: '/api/jobs/act',
    input: JobRef.extend({ action: JobAction, by: By }),
    output: Done,
  }),
  bulk: call({
    method: 'POST',
    path: '/api/jobs/bulk',
    input: z.object({ jobs: z.array(JobRef).min(1).max(200), action: JobAction, by: By }),
    output: BulkResult,
  }),
  queue: call({
    method: 'POST',
    path: '/api/jobs/queue',
    input: z.object({ queue: z.string().min(1), action: z.enum(['pause', 'resume']), by: By }),
    output: Done,
  }),
  schedule: call({
    method: 'POST',
    path: '/api/jobs/schedule',
    input: z.object({
      queue: z.string().min(1),
      name: z.string().min(1),
      action: z.enum(['pause', 'resume', 'run-now']),
      by: By,
    }),
    output: Done,
  }),
  retry: call({ method: 'POST', path: '/api/jobs/retry', input: JobRef.extend({ by: By.optional() }), output: Done }),
  // a failed job, removed
  dismiss: call({
    method: 'POST',
    path: '/api/jobs/dismiss',
    input: JobRef.extend({ by: By.optional() }),
    output: Done,
  }),
} as const;
