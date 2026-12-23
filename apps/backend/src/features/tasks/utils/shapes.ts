// The shapes of everything the companion keeps (state.ts saves them in companion.db: tasks in their own tables, the rest as
// JSON in its store): one strict Zod schema per record, so a record that doesn't fit (an unknown key, a state no machine
// names) stops the companion at start instead of misbehaving later. The states inside are named by their machines:
// ../machine.ts.
import { ITEM_KINDS, ITEM_STATES, PHASES, ROUTE_BY } from '@agentlab/core/companion-model';
import {
  Any,
  Attachment,
  Audit,
  Card,
  Case,
  ItemHistory,
  Line,
  Mirror,
  Nudge,
  Phases,
  Post,
  Queued,
  Spot,
  Turn,
  type HEADS,
  type MODES,
  type OUTCOMES,
  PARTY_KINDS,
  type PLACES,
  type TURN_BY,
} from '@agentlab/platform/companion/shapes';
import { z } from 'zod';
import { GithubUser, OpenPullZ, Review, ReviewBatch, ReviewEntry, ReviewStack } from '@/features/reviews/index.ts';

export type { Json } from '@agentlab/platform/chat';
export {
  Attachment,
  Audit,
  Card,
  Case,
  Clearing,
  CopyRecord,
  DmThread,
  Line,
  Mirror,
  PollSpec,
  Post,
  Queued,
  Turn,
  HEADS,
  MODES,
  OUTCOMES,
  PARTY_KINDS,
  PLACES,
  TURN_BY,
} from '@agentlab/platform/companion/shapes';
export type PartyKind = (typeof PARTY_KINDS)[number];
export type Head = (typeof HEADS)[number];
export type Mode = (typeof MODES)[number];
export type Place = (typeof PLACES)[number];
export type TurnBy = (typeof TURN_BY)[number];
export type Outcome = (typeof OUTCOMES)[number];

const Phase = z.enum(PHASES);
const ItemKind = z.enum(ITEM_KINDS);
const ItemState = z.enum(ITEM_STATES);

export const Party = z.strictObject({ kind: z.enum(PARTY_KINDS), user: z.string() });
export type Party = z.infer<typeof Party>;

export const Route = z.strictObject({ project: z.string(), by: z.enum(ROUTE_BY), why: z.string() });
export type Route = z.infer<typeof Route>;

// why: a usage limit (T3's resumer carries on at the reset) or an expired sign-in (the companion carries on once the
// agent's login changes) or a review held over "Reviews at a time" (the companion says "continue" when a slot is free);
// told: when the companion last said "continue" to a sign-in or slot wait.
export const Pause = z.strictObject({
  at: z.number(),
  resumes_at: z.number().nullable(),
  run: z.string().nullable(),
  why: z.enum(['limit', 'signin', 'slot']).default('limit'),
  told: z.number().optional(),
  checked: z.number().optional(), // when the companion last looked whether a limit wait was cancelled or settled
});
export type Pause = z.infer<typeof Pause>;

export const Retry = z.strictObject({
  state: z.enum(['idle', 'waiting', 'sent']),
  count: z.number().int(),
  at: z.number(),
});
export type Retry = z.infer<typeof Retry>;

export const CaseSummary = z.strictObject({ text: z.string(), count: z.number().int(), at: z.number() });
export type CaseSummary = z.infer<typeof CaseSummary>;

export const ItemData = z.strictObject({
  by: z.string().optional(),
  to: z.string().optional(),
  label: z.string().optional(),
  text: z.string().optional(),
  files: z.array(z.string()).optional(),
  private: z.boolean().optional(),
  first: z.boolean().optional(),
  ts: z.string().optional(),
  card: Card.optional(),
  ref: z.string().optional(),
  side: z.boolean().optional(),
  apart: z.boolean().optional(), // its text went as messages of their own, so a failed upload lost only the files
  attachments: z.array(Attachment).optional(),
  after: z.literal('turn').optional(),
  action: z.string().optional(),
  md: z.string().optional(),
  post: Post.optional(),
  where: z.string().optional(),
  msgs: z.array(Spot).nullable().optional(),
  reply: z.string().optional(),
  details: z.string().optional(),
  safe: z.boolean().optional(), // vacation mode's: the agent calls this reply safe to send without the owner's OK
  approve: z.boolean().optional(), // it waits for the owner's yes: they asked to approve it, or never asked for it in T3
  asker: z.string().optional(), // vacation mode's: the sender this reply answers (a case holds replies to several)
  nudge: Nudge.optional(), // the team watch's: what a message to a teammate is about
  question: z.boolean().optional(),
  poll: Any.optional(),
  raw_to: z.union([Any, z.array(z.string()), z.string()]).optional(),
  change: Any.optional(),
  note: z.string().optional(),
});
export type ItemData = z.infer<typeof ItemData>;

export const Item = ItemData.extend({
  id: z.string(),
  kind: ItemKind,
  state: ItemState,
  at: z.number(),
  updated: z.number(),
  history: ItemHistory,
});
export type Item = z.infer<typeof Item>;

// One task: a T3 chat followed from a chat thread (state.newTask).
export const Task = z.strictObject({
  thread: z.string(),
  title: z.string(),
  route: Route,
  channel: z.string(),
  thread_ts: z.string(),
  outbox: z.string(),
  trigger_ts: z.string(),
  line: Line.nullable(),
  start: z.string(),
  burst_start: z.string(),
  seen: z.string(),
  step_from: z.string(),
  asked: z.array(z.string()),
  prs: z.array(z.string()),
  workers_said: z.number().int(),
  last_status: z.string(),
  last_status_at: z.number(),
  quiet_since: z.number(),
  options: z.record(z.string(), z.string()),
  key: z.string().optional(),
  moved: z.boolean().optional(), // continued in the asker's private chat (tasks.moveToPrivate): its key is the guest one
  audit: Audit.optional(),
  party: Party.optional(),
  case: Case.optional(),
  turn: Turn.optional(),
  phase: Phase.optional(),
  phases: Phases.optional(),
  items: z.array(Item).optional(),
  items_rev: z.number().int().optional(),
  question: z.boolean().optional(),
  paused: Pause.optional(),
  retry: Retry.optional(),
  review: Review.optional(),
  preview: z.boolean().optional(),
  seen_ts: z.string().optional(),
  latest: z.string().optional(),
  ended: z.string().optional(),
  closed: z.string().optional(),
  poll: z.string().optional(),
  queue: z.array(Queued).optional(),
  down_since: z.number().optional(),
  source: z.string().optional(),
  source_ch: z.string().optional(),
  source_im: z.boolean().optional(),
  source_thread: z.string().nullable().optional(),
  what: z.string().optional(), // an errand's topic as triage named it, for its head card
  mirror: Mirror.optional(),
  owner_dm: z.string().optional(), // a group task's own thread in the owner's private chat (cases.ownerDm)
  summary: CaseSummary.optional(),
  headline: z.string().optional(),
  model: z.enum(['standard', 'default']).optional(),
  escalated: z.string().optional(),
  // who stopped its last turn: agentlab (the owner's Stop on the hub, a held review: no restart's cut) or the person in
  // T3; cleared by the next turn
  stop_cause: z.enum(['agentlab', 'person']).optional(),
  sending_rules: z.string().optional(), // the fingerprint of the sending rules the agent was last told (none: an old task)
  pause_closed: z.string().optional(), // why its last usage-limit wait ended cancelled: restart cancelled or settled
});
export type Task = z.infer<typeof Task>;

export const Poll = z.strictObject({
  id: z.string(),
  channel: z.string(),
  text: z.string(),
  question: z.string(),
  options: z.array(z.string()),
  closes: z.number(),
  multiple: z.boolean().optional(),
  votes: z.record(z.string(), z.array(z.number().int())),
  state: z.enum(['open', 'closed']),
  task: z.string(),
  ts: z.string(),
  closed: z.number().optional(),
  added_by: z.record(z.string(), z.string()).optional(),
});
export type Poll = z.infer<typeof Poll>;

export const Posted = z.strictObject({
  channel: z.string(),
  ts: z.string().nullable(),
  files: z.boolean().optional(),
  apart: z.boolean().optional(), // its text went as messages of their own, not as the files' caption
});

export const Draft = z.strictObject({
  status: z.enum(['pending', 'posted', 'revising', 'editing', 'discarded']).optional(),
  revision: z.number().int().optional(),
  chat: z.number().int().optional(), // the newest revision a chat was opened for: older revisions' chats are settled
  dm: z.string().optional(),
  thread: z.string().nullable().optional(),
  buttons: z.string().nullable().optional(),
  topic: z.string().optional(), // the draft's title, for its head as it ends
  mtime: z.number().optional(),
  posted: Posted.optional(),
});
export type Draft = z.infer<typeof Draft>;

// An ask in the requests channel waiting on the owner (inbox.ts).
export const Ask = z.strictObject({
  ch: z.string().optional(),
  ts: z.string().optional(),
  user: z.string().optional(),
  name: z.string().optional(),
  text: z.string().optional(),
  card: z.string().optional(),
  dm: z.string().optional(),
  status: z.enum(['pending', 'approved', 'declined']).optional(),
  ack: z.string().nullable().optional(),
});
export type Ask = z.infer<typeof Ask>;

// Someone asking the owner, collected from Slack (requests.ts).
export const Request = z.strictObject({
  ch: z.string(),
  ts: z.string(),
  thread_ts: z.string().nullable(),
  user: z.string(),
  im: z.boolean(),
  texts: z.array(z.string()),
  files: z.array(Any),
  tagged: z.boolean().optional(),
  first: z.number().optional(), // vacation mode's: when its first message was seen (epoch ms)
  held: z.boolean().optional(), // vacation mode's: the sender was told a reply is on its way
  reminder: z.string().optional(), // the team reminder this message replies to: the case's first message
  last: z.number().optional(),
  scope: z.enum(['dm', 'group', 'mention', 'team', 'thread', 'bot']).optional(), // vacation mode's: what kind of message it is
});
export type Request = z.infer<typeof Request>;

// Vacation mode's own record: what it is collecting, when it last answered each conversation, whether it was on at the
// last look (so its end is noticed once) and when the owner was last told what it did.
export const VacationReview = z.strictObject({
  task: z.string(),
  item: z.string(), // the ledger item holding the agent's draft
  draft: z.string(), // the agent's own draft
  round: z.number().int(), // checks made so far
  deep: z.boolean(), // the quick check was unsure: the deep tier decides
  strict: z.boolean().optional(), // the deep tier checks it from the start: it sent the case's earlier draft back
  held: z.boolean(), // the sender was told a reply is on its way (a usage limit made it wait)
  corrected: z.boolean().optional(), // the agent already got a draft of this case back once for files it mentions but does not carry
  byOwner: z.boolean().optional(), // the owner asked for this reply (in T3 or the case's thread): their rules do not stop it
  tries: z.number().int(), // checks that could not be made (the agent was away), not counting a usage limit
  notBefore: z.number(), // the next check is not before this (epoch ms)
  notes: z.array(z.string()), // what each check said
  limited: z.boolean(), // the next check waits for a usage limit's reset
  context: z.array(z.string()), // the conversation around the message (this conversation's words only)
  tiers: z.array(z.string()), // which tier did each step, for the case's cost record
});
export type VacationReview = z.infer<typeof VacationReview>;

// A check's send-back of one draft, held while the agent's turn runs, so it is read only when still about the newest draft.
export const SendBack = z.strictObject({
  task: z.string(),
  item: z.string(), // the ledger item holding the draft that was sent back
  why: z.string(), // the check's instruction to the agent
  ts: z.string(), // where the case's note of it is (the agent's turn is answered there)
  byOwner: z.boolean(), // the owner asked for the reply: the turn stays theirs
});
export type SendBack = z.infer<typeof SendBack>;

// A sender vacation mode answers in a case that is not their own errand: where they wrote.
export const VacationAsk = z.strictObject({
  ch: z.string(),
  thread: z.string(), // the thread root their message is in
  link: z.string(), // their message
});
export type VacationAsk = z.infer<typeof VacationAsk>;

// A reminder the team watch sent, kept for the day's digest.
export const Reminded = z.strictObject({
  to: z.string(), // the teammate's name
  text: z.string(),
  matters: z.string(), // the goal it served
});
export type Reminded = z.infer<typeof Reminded>;

// One conversation vacation mode handled since the last digest (one sender's, in a thread or a direct message), as it
// stands now: the digest counts each of these once, whatever number of messages and events it took.
export const VacationChat = z.strictObject({
  replied: z.boolean(), // at least one reply went out for the person
  quiet: z.boolean(), // its latest message was settled without a reply (left alone, nothing to say)
  open: z.strictObject({ kind: z.enum(['held', 'failed']), line: z.string() }).optional(), // still on the person: a held reply, a reply that could not go
});
export type VacationChat = z.infer<typeof VacationChat>;

// The conversations of a digest's period by where each stands at the digest (each in exactly one).
export const ReplyCounts = z.strictObject({
  answered: z.number(),
  waiting: z.number(), // held, and not answered yet
  quiet: z.number(),
  failed: z.number(),
  working: z.number(), // still being answered
});
export type ReplyCounts = z.infer<typeof ReplyCounts>;

// Everything one digest is written from: taken when its turn starts, so what happens during the turn counts toward the next.
export const DigestFacts = z.strictObject({
  when: z.enum(['daily', 'ended']),
  stats: z.record(z.string(), z.number()), // the day's counts by event kind (the digest reads the team's and the reviews' from it)
  replies: ReplyCounts.default({ answered: 0, waiting: 0, quiet: 0, failed: 0, working: 0 }), // the day's conversations
  report: z.array(z.string()), // the team looks' progress lines, as they wrote them
  reminded: z.array(Reminded),
  needs: z.array(z.string()), // what only the person can do, still open at the digest: held replies, replies that could not go
  notes: z.array(z.string()), // the person's notes, with their goals
});
export type DigestFacts = z.infer<typeof DigestFacts>;

export const VacationRecord = z.strictObject({
  notes: z.array(z.strictObject({ at: z.number(), text: z.string() })).optional(), // what the person replied to a digest, until the mode ends or starts anew
  chats: z.record(z.string(), VacationChat).optional(), // "<sender> <conversation>" -> where it stands, since the last digest
  composing: z.strictObject({ task: z.string(), facts: DigestFacts }).optional(), // the digest being written, and what it is written from
  hosted: z.record(z.string(), z.record(z.string(), VacationAsk)).optional(), // by case, then sender: the senders a case answers
  reviews: z.record(z.string(), VacationReview).optional(), // drafts waiting for their check, by task and item
  arrived: z.record(z.string(), z.number()).optional(), // when a case's message was first seen (epoch ms), until it is answered
  context: z.record(z.string(), z.array(z.string())).optional(), // a started case's conversation, until its exchange ends (every check of its drafts reads it)
  received: z.record(z.string(), z.array(z.string())).optional(), // the files a sender sent, as the agent sees their paths, until their message is answered (the check is shown them)
  tiers: z.record(z.string(), z.array(z.string())).optional(), // the tiers a started case has used so far, until its draft is handed in
  holding: z.record(z.string(), z.boolean()).optional(), // a case whose sender was already told it was passed on, until its reply is sent
  corrected: z.record(z.string(), z.boolean()).optional(), // a case whose draft went back to the agent for files it did not carry, until its reply ends
  strict: z.record(z.string(), z.boolean()).optional(), // a case whose draft the deep tier sent back: its next draft is checked by the deep tier too, until its reply ends
  backs: z.array(SendBack).optional(), // the checks' send-backs the agent has not been told yet (its turn runs)
  followed: z.record(z.string(), z.number()).optional(), // a case the sender wrote to again after its reply went: how many ledger items it had then
  own: z.array(z.string()).optional(), // the ts of the latest messages the companion posted to senders, to tell them from the person's own
  pending: z.record(z.string(), Request),
  replied: z.record(z.string(), z.number()),
  active: z.boolean(),
  since: z.number(),
  digest: z.number(),
  digestDay: z.string().optional(), // the owner's day (2026-12-14) the last digest was counted for; none: the day of `digest`
  stats: z.record(z.string(), z.number()), // what happened since the last digest, by event kind (the replies are counted from `chats`)
  team: z
    .strictObject({
      sent: z.record(z.string(), z.number()), // "<teammate> <reminder key>" -> when it was sent
      days: z.record(z.string(), z.record(z.string(), z.number())), // teammate -> day -> nudges sent
      snoozed: z.record(z.string(), z.number()), // teammate -> asked for quiet until
      zones: z.record(z.string(), z.string()).default({}), // teammate -> their timezone (from their Slack profile)
      activity: z.record(z.string(), z.array(z.number())).default({}), // teammate -> when they were seen active
      lastRun: z.number(), // when the team was last looked at
      running: z.string(), // the task key of a run in progress ('' when none)
      seen: z.array(z.string()), // the open pull requests the last run saw (to know which are gone)
      report: z.array(z.string()), // the look's lines of progress since the last digest
      reminded: z.array(Reminded).default([]), // the reminders sent since the last digest
    })
    .optional(),
});
export type VacationRecord = z.infer<typeof VacationRecord>;

export const Invite = z.strictObject({
  ch: z.string(),
  thread_ts: z.string().nullable(),
  ts: z.string(),
  text: z.string(),
  at: z.number(),
});
export type Invite = z.infer<typeof Invite>;

// Everything state.ts keeps: tasks by key, the rest one record per key. The Python companion's review_queue is not
// here: its entries became review jobs on the first start (migrate.ts).
export const State = z.strictObject({
  tasks: z.record(z.string(), Task),
  polls: z.record(z.string(), Poll),
  drafts: z.record(z.string(), Draft),
  refused: z.array(z.string()),
  inbox: z.record(z.string(), Ask).optional(),
  review_batch: ReviewBatch.nullable().optional(),
  review_ended: z.array(ReviewBatch).optional(), // batches that ended lately: a review continued in T3 updates its card
  review_reruns: z.array(ReviewEntry).optional(),
  review_stacks: z.array(ReviewStack).optional(),
  review_paused: z.array(z.string()).optional(), // PR ids whose author paused the reviews of them, until they ask again
  pulls: z.array(OpenPullZ).optional(),
  github_people: z.strictObject({ at: z.number(), list: z.array(GithubUser) }).optional(),
  github_repos: z.strictObject({ at: z.number(), list: z.array(z.string()) }).optional(),
  watch_posted: z.array(z.string()).optional(), // watch notices posted that the agent has not marked taken yet: never posted again
  authors_told: z.record(z.string(), z.string()).optional(),
  awaiting_invite: z.record(z.string(), Invite).optional(),
  evidence_pruned: z.number().optional(),
  _invite_check: z.number().optional(),
  _drafts_retry: z.number().optional(),
  pending_requests: z.record(z.string(), Request).optional(),
  vacation: VacationRecord.optional(),
});
export type State = z.infer<typeof State>;

// --- the chat seam: what the transports hand the core, not kept in State (@agentlab/platform/chat) ---------------
export type { Action, Button, Message, Style, ThreadMessage } from '@agentlab/platform/chat';
