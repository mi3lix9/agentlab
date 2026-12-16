// The shapes of the JSON a companion.db column holds (a task's, a ledger item's and a thread line's fields that are
// nested values, see columns.ts), as strict Zod schemas: a column is checked against its schema on write and parsed by it
// on read. The tasks feature builds its whole-record shapes (tasks/utils/shapes.ts) from them.
import { FILE_STATES, ITEM_STATES, PHASES } from '@agentlab/core/companion-model';
import { z } from 'zod';

export const Any = z.record(z.string(), z.unknown());

const ItemState = z.enum(ITEM_STATES);
const FileState = z.enum(FILE_STATES);

export const PARTY_KINDS = ['owner', 'colleague', 'errand'] as const;
export const HEADS = ['own', 'card', 'errand'] as const;
export const MODES = ['private', 'shared'] as const;
// where a turn's message was written; 'source' is the channel thread an errand's message came from (its own 'thread' is the
// owner's DM), 'owner_dm' a task's own thread in the owner's private chat (cases.ownerDm)
export const PLACES = ['thread', 'case', 't3', 'source', 'owner_dm'] as const;
export const TURN_BY = ['owner', 'colleague', 'decision', 't3', 'system'] as const;
export const OUTCOMES = ['answered', 'asked', 'silent', 'nothing_to_do', 'failed', 'stopped'] as const;

// A thread in the owner's DM: its head message (ch, ts), and the head's text when the companion keeps it current.
export const DmThread = z.strictObject({ ch: z.string(), ts: z.string(), md: z.string().optional() });
export type DmThread = z.infer<typeof DmThread>;

export const Case = z.strictObject({
  head: z.enum(HEADS),
  mode: z.enum(MODES),
  copy: DmThread.nullable(), // the copy of the colleague's conversation; null for an errand
  private: DmThread, // the owner and the companion
});
export type Case = z.infer<typeof Case>;

export const Turn = z.strictObject({
  n: z.number().int().optional(),
  by: z.enum(TURN_BY).optional(),
  place: z.enum(PLACES).optional(),
  state: z.enum(['running', 'ended']).optional(),
  outcome: z.union([z.enum(OUTCOMES), z.literal('')]).optional(),
  at: z.number().optional(), // epoch ms
  since: z.number().optional(), // epoch ms of the latest message that took the running turn over (a "btw"), when later than `at`
  who: z.string().optional(), // the person whose message the turn answers, when it is not the owner
  nudged: z.string().optional(), // a stamp: when the turn got its one follow-up for an answer
  ended: z.number().optional(), // epoch ms
});
export type Turn = z.infer<typeof Turn>;

// A thinking line: where it was posted (it is always edited there).
export const Line = z.strictObject({ ch: z.string(), ts: z.string(), since: z.number() }); // since: epoch ms
export type Line = z.infer<typeof Line>;

// Who started a task and how; "for": who a run from the hub was for.
export const Audit = z.strictObject({
  by: z.string(),
  via: z.string(),
  approved_by: z.string().nullable(),
  for: z.string().nullable(),
  at: z.number(), // epoch ms
});
export type Audit = z.infer<typeof Audit>;

// A message that waited for the turn under way (cases.queue).
export const Queued = z.strictObject({
  by: z.string(),
  text: z.string(),
  files: z.array(Any).nullable(),
  ts: z.string(),
});
export type Queued = z.infer<typeof Queued>;

export const Card = z.strictObject({ ch: z.string(), ts: z.string() });
export type Card = z.infer<typeof Card>;

export const PollSpec = z.strictObject({
  question: z.string(),
  options: z.array(z.string()),
  closes: z.number(), // epoch ms
  multiple: z.boolean(),
});
export type PollSpec = z.infer<typeof PollSpec>;

export const Spot = z.tuple([z.string(), z.string()]);

// A message, poll or edit the agent wants out, checked (posts.ts).
export const Post = z.strictObject({
  channel: z.string().optional(),
  to: z.array(z.string()).optional(),
  app: z.string().optional(), // the chat app `to` are on, when it is not the task's own (the agent's "on")
  via: z.enum(['last', 'only']).optional(), // how the people list picked that app when the agent named none
  thread: z.string().optional(),
  text: z.string().optional(),
  poll: PollSpec.optional(),
  edit: z.string().optional(),
  where: z.string().optional(),
  msgs: z.array(Spot).optional(),
});
export type Post = z.infer<typeof Post>;

// A file on a message: path once ready ('' when held); note: why it was held, failed or withheld.
export const Attachment = z.strictObject({ name: z.string(), path: z.string(), state: FileState, note: z.string() });
export type Attachment = z.infer<typeof Attachment>;

export const CopyRecord = z.strictObject({
  ts: z.string(),
  who: z.string(),
  copy: z.string(),
  state: z.enum(['copied', 'edited', 'deleted', 'failed']),
  sig: z.string(),
  files: z.array(Attachment),
  note: z.string(),
  seen: z.string().optional(),
  seen_at: z.number().optional(), // epoch ms
});
export type CopyRecord = z.infer<typeof CopyRecord>;

export const Clearing = z.strictObject({
  ch: z.string(),
  heads: z.array(z.string()),
  done: z.number().int(),
  total: z.number().int(),
});
export type Clearing = z.infer<typeof Clearing>;

export const Mirror = z.strictObject({
  since: z.string(),
  latest: z.number(),
  copies: z.record(z.string(), CopyRecord),
  posted: z.array(z.number()).optional(),
  total: z.number().int().optional(),
  clearing: Clearing.optional(),
});
export type Mirror = z.infer<typeof Mirror>;

// A ledger item's history: each state it was in, when (epoch ms) and why.
export const ItemHistory = z.array(z.tuple([ItemState, z.number(), z.string()]));

// A task's phases: each phase it was in and when it entered it (epoch ms).
export const Phases = z.array(z.tuple([z.enum(PHASES), z.number()]));

// Who a ledger item went to, as an older companion wrote it.
export const RawTo = z.union([Any, z.array(z.string()), z.string()]);

// Vacation mode's team watch: what a nudge to a teammate is about (the person's instruction it serves, what makes it urgent).
export const Nudge = z.strictObject({
  to: z.string(), // the teammate's chat id
  keys: z.array(z.string()),
  matters: z.string(),
  urgent: z.string(),
});
export type Nudge = z.infer<typeof Nudge>;

// The files of a thread line's message.
export const LineFiles = z.array(z.string());
