// The shapes of a pull request review the companion keeps (the reviews feature's; the tasks' state holds them): the
// review a task runs, the batch of reviews asked for together and its stacks, and who follows each. One strict Zod schema
// per record, like the tasks' (../../tasks/utils/shapes.ts).
import { Plan } from '@agentlab/platform/review/triage';
import { z } from 'zod';
import { adoptState, REVIEW_STATES, WAIT_WHYS } from '@/features/reviews/review.machine.ts';

export const Counts = z.strictObject({
  findings: z.number().int(),
  blocking: z.number().int(),
  open: z.number().int(),
  open_blocking: z.number().int(),
  qa: z.string(),
});

const ShownFinding = z.strictObject({
  title: z.string(),
  severity: z.string(),
  lane: z.string(),
  path: z.string(),
  line: z.number().int().nullable(),
  start_line: z.number().int().nullable(),
  body: z.string(),
  link: z.string(),
  excerpt: z.string().optional(),
});
export const Detail = z.strictObject({
  findings: z.array(ShownFinding),
  qa: z.strictObject({ verdict: z.string(), text: z.string(), url: z.string() }),
  review_url: z.string(),
});

// What posting a review on GitHub did: whether it went, the review's link, how many comments stand inline and how many
// moved into the review's body, and what went wrong.
export const Publish = z.strictObject({
  ok: z.boolean(),
  url: z.string(),
  comments: z.number().int(),
  moved: z.number().int(),
  problems: z.array(z.string()),
});
export type Publish = z.infer<typeof Publish>;

// The code findings a review posted while its QA still ran, on `head`: what the full hand-over leaves out when it is
// posted, and how each earlier thread it settled stands now (null: closed).
export const Early = z.strictObject({
  head: z.string(),
  url: z.string(),
  summary: z.string(),
  comments: z.number().int(),
  findings: z.array(z.strictObject({ path: z.string(), title: z.string() })),
  threads: z.record(z.string(), z.enum(['blocking', 'non-blocking']).nullable()),
});
export type Early = z.infer<typeof Early>;

// How a review was asked for: in chat (a message or a thread's reply), on the hub, as a Docket hand-over, or by the agent's
// own review item.
export const SOURCES = ['chat', 'hub', 'docket', 'agent'] as const;
export const Source = z.enum(SOURCES);
export type Source = z.infer<typeof Source>;

// The pull request a review task runs, and what it published.
export const Review = z.strictObject({
  id: z.string().optional(),
  repo: z.string().optional(),
  number: z.number().int().optional(),
  url: z.string().optional(),
  head: z.string().optional(),
  installation: z.number().int().optional(),
  rereview: z.string().optional(),
  author: z.string().optional(),
  title: z.string().optional(),
  asked_by: z.array(z.string()).optional(),
  published: z.string().optional(),
  summary: z.string().optional(),
  plan: Plan.optional(), // the triage's choice of models and lanes; none when the review ran as it always did
  counts: Counts.optional(),
  detail: Detail.optional(),
  request: z.string().optional(), // the request that asked for it: its trace's key until the task existed
  via: Source.optional(),
  rereview_of: z.string().optional(), // the task key of the earlier review of this PR that this one asks again
  handover: z.string().optional(), // the Docket hand-over it answers
  early: Early.optional(), // its code findings, posted while QA still ran
  handed: z.number().optional(), // when its review.json was handed over (epoch ms)
  publish: Publish.optional(),
  refused: z.number().optional(), // the newest review-guard refusal in its chat recorded in the trace (epoch ms)
});
export type Review = z.infer<typeof Review>;

export const Spot = z.strictObject({ channel: z.string(), ts: z.string() });
export type Spot = z.infer<typeof Spot>;

const ReviewStateZ = z.enum(REVIEW_STATES);

// Why a review waits, since when, and until when it is known to (a usage limit's reset).
export const Wait = z.strictObject({ why: z.enum(WAIT_WHYS), since: z.number(), until: z.number().optional() });
export type Wait = z.infer<typeof Wait>;

// A colleague following a review: their thread, the status message kept current there.
export const Asker = z.strictObject({
  channel: z.string(),
  thread: z.string(),
  user: z.string(),
  name: z.string(),
  ts: z.string(),
  msg: z.string().nullable(),
  md: z.string(),
  shown: z.string(),
  told: ReviewStateZ.optional(),
});
export type Asker = z.infer<typeof Asker>;

// An entry stored before the lifecycle had waiting reasons: queued, paused (with its `signin` flag and `paused` resume
// time) and waiting become the states and the `wait` they stand for; nothing in the stored data is rewritten.
function adoptEntry(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || 'wait' in raw) return raw;
  const { paused, signin, ...rest } = raw as Record<string, unknown>;
  const state = typeof rest['state'] === 'string' ? rest['state'] : undefined;
  const adopted = adoptState(state, signin === true);
  if (!adopted) return rest;
  const wait = adopted.why
    ? { wait: { why: adopted.why, since: Date.now(), ...(typeof paused === 'number' ? { until: paused } : {}) } }
    : {};
  return { ...rest, state: adopted.state, ...wait };
}

// A pull request in the review batch; "for": the colleagues following it. Its job (queued, retrying, failed) is the
// review job with id `job`, which is also the id of the request that asked for it.
export const ReviewEntry = z.preprocess(
  adoptEntry,
  z.strictObject({
    id: z.string().optional(),
    url: z.string().optional(),
    title: z.string().optional(),
    state: ReviewStateZ.optional(),
    wait: Wait.optional(), // while it waits: why and since when
    asked: Spot.optional(),
    for: z.array(Asker).optional(),
    by_owner: z.boolean().optional(), // the owner asked for it or approved it: the Reviews switch never turns it down
    via: Source.optional(),
    handover: z.string().optional(), // the Docket hand-over it answers
    task: z.string().optional(),
    rereview: z.string().optional(),
    rereview_of: z.string().optional(),
    began: z.number().optional(),
    detail: z.string().optional(),
    link: z.string().optional(),
    ended: z.number().optional(),
    counts: Counts.optional(),
    nudged: z.boolean().optional(),
    job: z.string().optional(),
    replaced_by: z.string().optional(), // the job of the newer review this one is stopped for
  }),
);
export type ReviewEntry = z.infer<typeof ReviewEntry>;

export const ReviewBatch = z.strictObject({
  channel: z.string().optional(),
  thread: z.string().nullable().optional(),
  card: z.string().nullable().optional(),
  prs: z.array(ReviewEntry).optional(),
  limit_told: z.boolean().optional(),
  limit_msg: z.string().optional(), // the "paused for the usage limit" message, until it says cancelled
  limit_ch: z.string().optional(), // the chat that message is in (the owner's own, whatever the batch's thread is)
  signin_told: z.boolean().optional(),
});
export type ReviewBatch = z.infer<typeof ReviewBatch>;

// Where a review was asked for, and by whom (by: a colleague; none: the owner).
export const Origin = z.strictObject({
  channel: z.string(),
  thread_ts: z.string(),
  trigger_ts: z.string(),
  via: z.string(),
  by: z.string().optional(),
  approved_by: z.string().optional(),
});
export type Origin = z.infer<typeof Origin>;

export const ReviewStack = z.strictObject({
  id: z.string(),
  repo: z.string(),
  number: z.number().int(),
  state: z.enum(['reviewing', 'done', 'stopped']),
  origin: Origin.nullable(),
  via: Source.optional(), // how it was asked, as each of its pull requests is when its turn comes
  current: z.string().nullable(),
  seen: z.array(z.number().int()),
  size: z.number().int(),
  started: z.string(),
});
export type ReviewStack = z.infer<typeof ReviewStack>;

export const GithubUser = z.strictObject({ login: z.string(), avatar: z.string() });
const LabelZ = z.strictObject({ name: z.string(), color: z.string() });
export const OpenPullZ = z.strictObject({
  id: z.string(),
  repo: z.string(),
  number: z.number().int(),
  title: z.string(),
  url: z.string(),
  draft: z.boolean(),
  author: z.string(),
  avatar: z.string(),
  labels: z.array(LabelZ),
  additions: z.number().int(),
  deletions: z.number().int(),
  created: z.string(),
  updated: z.string(),
  head: z.string(),
  ci: z.enum(['passing', 'failing', 'running', '']),
});
