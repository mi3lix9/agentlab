// The companion bridge: what a companion asks its agent's T3 (served by the agent's Accounts app on :8790, keyed by
// that companion's own ~/.config/agent/bridge-keys/<name>.key, sent as X-Agent-Key and compared in constant time).
import { z } from 'zod';
import { effortOfStored, EFFORTS, ModelsView, tierOfStored, TIERS } from './models.ts';
import { call, Done } from './rpc.ts';
import { fromWireSecondsOrNull, wireSecondsOrNull } from './wire-time.ts';

export const KEY_HEADER = 'x-agent-key';
export const MAX_TRIAGE = 80_000; // characters of a triage prompt (the quick tier gets 20 000, the others a diff too)
export const MAX_TRIAGE_IMAGES = 6; // images that may go with a triage prompt

// An effort relative to the model's own levels; a companion of an older release may still send low, medium or high.
const Effort = z.preprocess(effortOfStored, z.enum(EFFORTS));

const Thread = z.object({ thread: z.string().min(1) });
const Message = Thread.extend({ message: z.string() });

export const StartInput = z.object({
  // the companion's job id: a start retried after a timeout gets the chat the first one opened
  requestId: z.string().min(1).max(200),
  project: z.string().min(1).default('/workspace'),
  title: z.string().max(120).optional(),
  message: z.string(),
  companion: z.string().optional(), // its name: the chat gets this companion's Docket tools and role
  tier: z.preprocess(tierOfStored, z.enum(['default', 'leafy', ...TIERS])).default('default'), // default: T3's default model; leafy: the owner's tier for tasks
  effort: Effort.optional(), // the chat's reasoning effort; the model's own default when left out
});

// T3's delivery of a sent message: 'queued' when the chat reads it only after its current step ends
export const Sent = Done.extend({ delivery: z.string().default('') });

export const Handover = z.object({
  id: z.string().min(1), // the run and its attempt: handing the same one back twice is a no-op
  kind: z.enum(['review']), // merges run as the owner in their own agent, never as the companion's GitHub App
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  number: z.number().int().positive(),
  // withdrawn: the run no longer wants it (stopped, failed, or its owner stopped the review): its review chat stops
  state: z.enum(['open', 'taken', 'withdrawn']).default('open'),
});

// refused: no GitHub App, or it may not do this on that repository; the agent then does it itself or asks the owner
export const HandBack = z.discriminatedUnion('state', [
  z.object({
    id: z.string().min(1),
    state: z.literal('done'),
    verdict: z.enum(['approve', 'changes']).optional(), // reviews only
    summary: z.string().max(20_000).default(''),
    url: z.string().default(''),
    head: z.string().max(64).default(''), // the commit the review was published at: an unchanged PR keeps its verdict
    findings: z.number().int().min(0).default(0), // findings it leaves open: its new ones and earlier ones still standing
  }),
  z.object({ id: z.string().min(1), state: z.literal('refused'), problem: z.string().max(2000) }),
  // the owner stopped the review: the run waits on them instead of reviewing it itself
  z.object({ id: z.string().min(1), state: z.literal('withdrawn'), problem: z.string().max(2000).default('') }),
]);

const Item = z.record(z.string(), z.unknown()); // a turn item or a pull request, as T3 wrote it

// Who cut a run that was cancelled or interrupted, judged when it was read: a T3 restart, its owner, or too fresh to
// tell (a restart T3 has not written its new start for yet looks the same).
export const Cut = z.enum(['restart', 'owner', 'unsure']);

// A chat's state at a glance: its runs, new answers since the asked time, open questions, workers and pull requests.
export const Snapshot = z.object({
  running: z.boolean(),
  started: z.boolean(), // its open run has started: T3 handed the turn to the agent (not while queued or preparing its worktree)
  last_status: z.string().nullable(),
  last_done: z.string().nullable(),
  last_cut: Cut.nullable(), // its last run's, when it was cancelled
  requested: z.string().nullable(), // when its newest run was asked for
  messages: z.array(z.tuple([z.string(), z.string().nullable(), z.string().nullable()])), // [id, created, text]
  requests: z.array(z.tuple([z.string(), z.string().nullable(), Item])), // [id, kind, its turn item]: open boxes
  asked: z.array(Item), // questions answered by any message (the turn ended on them)
  workers: z.array(z.tuple([z.string(), z.string().nullable(), z.boolean()])), // [thread, title, running]
  prs: z.array(Item),
  interrupted_at: z.string().nullable(),
  interrupted_cut: Cut.nullable(),
  typed: z.string().nullable(), // the chat's latest ask when the owner typed it in T3 itself, else null
  title: z.string().nullable(), // the chat's title now (it is renamed by the agent or in T3)
  error: z.string(), // its latest error turn item (T3's JSON) when its last run failed, else ''
  limit: z.tuple([z.boolean(), z.number().nullable()]), // a usage limit stopped its last run, and when it resets
  closed: z.string().default(''), // why the chat is closed in T3 (deleted, archived, marked settled), '' while it is open
  // [epoch ms, why] of the tool calls the review guard refused in a review chat (the agent keeps the latest few; none from
  // an agent too old to say)
  refusals: z.array(z.tuple([z.number(), z.string()])).optional(),
});
export type Snapshot = z.infer<typeof Snapshot>;

// A snapshot's limit reset between the agent's ms and the wire's epoch seconds (wire-time.ts).
export const snapshotToWire = (s: Snapshot): Snapshot => ({ ...s, limit: [s.limit[0], wireSecondsOrNull(s.limit[1])] });
export const snapshotFromWire = (s: Snapshot): Snapshot => ({
  ...s,
  limit: [s.limit[0], fromWireSecondsOrNull(s.limit[1])],
});

// What a side answer and a status reply tell of a chat. Times are T3's.
export const ChatRecord = z.object({
  open_since: z.string().nullable(), // when its oldest open run was asked for
  last_answer: z.string(),
  question: z.boolean(), // an open question box (one answered by message just takes the next message)
  first_ask: z.string(),
  asks: z.array(z.tuple([z.string().nullable(), z.string()])), // its owner's latest messages, oldest first
  said: z.array(z.tuple([z.string().nullable(), z.string()])), // its latest answers, oldest first
  steps: z.array(z.string()), // its latest steps, oldest first
  worker_steps: z.record(z.string(), z.array(z.string())),
  // why a chat waiting out a usage limit won't be started again ('' while it waits): settled in T3, or its restart
  // cancelled by the owner
  pause_closed: z.string(),
});
export type ChatRecord = z.infer<typeof ChatRecord>;

// Where a chat stands in the owner's list in T3 (times are on this wire's epoch seconds).
export const ChatState = z.object({
  settled: z.boolean(),
  pinned: z.boolean(),
  snoozed: z.boolean(),
  closed: z.boolean(), // archived or deleted
  lastRunAt: z.number(), // when its newest run was asked for, 0 with none
});
export type ChatState = z.infer<typeof ChatState>;

// T3's projects and its newest chats, for routing a new chat.
export const Routing = z.object({
  projects: z.array(z.object({ id: z.string(), title: z.string().nullable(), root: z.string().nullable() })),
  chats: z.array(
    z.object({ project: z.string().nullable(), title: z.string().nullable(), repos: z.array(z.string()) }),
  ),
});
export type Routing = z.infer<typeof Routing>;

export const bridge = {
  start: call({ method: 'POST', path: '/api/t3/start', input: StartInput, output: z.object({ threadId: z.string() }) }),
  send: call({ method: 'POST', path: '/api/t3/send', input: Message, output: Sent }),
  respond: call({ method: 'POST', path: '/api/t3/respond', input: Message, output: Done }), // its open question box
  stop: call({ method: 'POST', path: '/api/t3/stop', input: Thread, output: Done }),
  archive: call({ method: 'POST', path: '/api/t3/archive', input: Thread, output: Done }),
  // a finished PR review: its chat's and its workers' worktrees are dropped in the background
  release: call({
    method: 'POST',
    path: '/api/t3/release',
    input: Thread,
    output: z.object({ releasing: z.string() }),
  }),
  // a finished chat leaves the owner's active list in T3 (settled, still there to read; T3 unsettles it for a next turn)
  settle: call({ method: 'POST', path: '/api/t3/settle', input: Thread, output: Done }),
  // a chat that needs the owner again is back in their active list
  unsettle: call({ method: 'POST', path: '/api/t3/unsettle', input: Thread, output: Done }),
  // the chat's next turns run on the agent's default model, with the whole conversation
  escalate: call({ method: 'POST', path: '/api/t3/escalate', input: Thread, output: Done }),
  // what each tier runs on, on the agent's own provider (from T3's settings, manifest and live listing)
  models: call({ method: 'GET', path: '/api/t3/models', input: z.object({}), output: ModelsView }),
  // one read-only model call on the agent's own provider
  triage: call({
    method: 'POST',
    path: '/api/t3/triage',
    input: z.object({
      message: z.string().max(MAX_TRIAGE),
      model: z.preprocess(tierOfStored, z.enum(TIERS)).optional(), // the owner's triage tier when left out
      effort: Effort.optional(), // the model's own default when left out
      images: z.array(z.string().min(1)).max(MAX_TRIAGE_IMAGES).optional(), // paths in the agent's /workspace/.companion
    }),
    output: z.object({ text: z.string() }),
  }),
  // when the agent's model login was last written (a sign-in or a token refresh), epoch seconds on this wire; 0 when it
  // has none.
  // A companion asks while a chat waits for sign-in, and says "continue" once it is newer than the failure.
  login: call({
    method: 'GET',
    path: '/api/t3/login',
    input: z.object({}),
    output: z.object({ changedAt: z.number() }),
  }),
  // when a usage limit holds the agent until (epoch seconds on this wire), null when it is not held: a companion starts
  // no review while it is
  paused: call({
    method: 'GET',
    path: '/api/t3/paused',
    input: z.object({}),
    output: z.object({ until: z.number().nullable() }),
  }),
  // the runs of this chat whose restart after a usage limit (the resumer's "continue") the owner cancelled: a companion
  // asks while a chat waits out the limit, and stops waiting once its run is among them
  restarts: call({
    method: 'POST',
    path: '/api/t3/restarts',
    input: Thread,
    output: z.object({ cancelled: z.array(z.string()) }),
  }),
  // Docket's pipeline hands a card's pull request to the companion to review as its GitHub App; the companion asks for
  // them on its poll and hands each back once
  handovers: call({
    method: 'GET',
    path: '/api/handovers',
    input: z.object({}),
    output: z.object({ items: z.array(Handover) }),
  }),
  // the companion started on one: the pipeline then waits for its answer instead of reviewing it itself; taken false:
  // the run no longer wants it (withdrawn or answered), so the companion does not review it
  take: call({
    method: 'POST',
    path: '/api/handovers/take',
    input: z.object({ id: z.string().min(1) }),
    output: Done.extend({ taken: z.boolean() }),
  }),
  handBack: call({ method: 'POST', path: '/api/handovers/done', input: HandBack, output: Done }),
  // the companion's pass: each chat's snapshot by `thread since` (its new answers after `since`, T3's time), and the
  // chats with an open run with their parents
  read: call({
    method: 'POST',
    path: '/api/t3/read',
    input: z.object({ chats: z.array(z.tuple([z.string().min(1), z.string()])).max(500) }),
    output: z.object({ snapshots: z.record(z.string(), Snapshot), open: z.array(z.string()) }),
  }),
  // holds until what `read` would answer for these chats differs from what it answers now, or waitS passes (changed
  // false): the companion's pass runs on a change instead of on a timer
  wait: call({
    method: 'POST',
    path: '/api/t3/wait',
    input: z.object({
      chats: z.array(z.tuple([z.string().min(1), z.string()])).max(500),
      waitS: z.number().int().min(1).max(30),
    }),
    output: z.object({ changed: z.boolean() }),
  }),
  record: call({ method: 'POST', path: '/api/t3/record', input: Thread, output: ChatRecord }),
  // where each of these chats stands in the owner's list; a chat T3 has no row for is left out
  states: call({
    method: 'POST',
    path: '/api/t3/states',
    input: z.object({ threads: z.array(z.string().min(1)).max(500) }),
    output: z.object({ states: z.record(z.string(), ChatState) }),
  }),
  // after a stop: whether T3 shows the chat and the chats it started settled within waitS (read each second)
  settled: call({
    method: 'POST',
    path: '/api/t3/settled',
    input: Thread.extend({ waitS: z.number().int().min(0).max(60) }),
    output: z.object({ settled: z.boolean() }),
  }),
  routing: call({ method: 'GET', path: '/api/t3/routing', input: z.object({}), output: Routing }),
  // T3's default model ('' when it has none)
  model: call({ method: 'GET', path: '/api/t3/model', input: z.object({}), output: z.object({ model: z.string() }) }),
} as const;

// A start refused because the agent is out of usage: status 429, with when the limit resets (epoch seconds on this
// wire, null: unknown).
export const LIMITED = 429;
export const LimitOffer = z.object({ resets_at: z.number().nullable() });

// The key a snapshot is kept under in a read: one per chat and since.
export function readKey(thread: string, since: string): string {
  return `${thread} ${since}`;
}

// Whether the agent answers at all (it is down while its container restarts).
export const health = call({
  method: 'GET',
  path: '/health',
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
});
