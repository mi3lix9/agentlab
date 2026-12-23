// The companion <-> hub contract: every table of companion.db (the companion writes, the hub reads) and config.db (the
// hub writes, the companion reads), with the shapes of their JSON columns. Folder <data>/companions/<name>/.
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import type { DecisionKind, DecisionState } from '@agentlab/core/companion-model';
import type { SentSource } from '@agentlab/core/sent-rules';
import { z } from 'zod';
import { jsonColumn, jsonValue } from '../utils/json-column.ts';

const TASK_STATUSES = ['working', 'waiting', 'paused', 'done', 'failed', 'stopped'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

// A JSON object of no fixed shape.
export const Json = z.record(z.string(), z.unknown());
export type Json = z.infer<typeof Json>;

// --- companion.db -----------------------------------------------------------------------------------------------

// Something that happened, for the hub's activity: append-only.
export const events = sqliteTable(
  'events',
  {
    id: integer('id').primaryKey(),
    at: integer('at_ms').notNull(),
    kind: text('kind'),
    title: text('title'),
    task: text('task'),
    to: text('to'),
    detail: text('detail'),
    ok: integer('ok', { mode: 'boolean' }).notNull().default(true),
  },
  (t) => [index('events_at').on(t.at), index('events_kind').on(t.kind, t.at), index('events_task').on(t.task, t.at)],
);

// Every message that went to a person or channel, once, whatever produced it (CompanionStore.sent): the hub's Sent list
// reads it, and so do the digest's thread and the activity feed. `task` is the key of the task or case it belongs to;
// `link` the chat app's link to the message; `channel`, `ts` and `thread` where it is (null on a row older than them, or
// one that did not go); `why` what the chat app said when it did not take it.
export const messages = sqliteTable(
  'messages',
  {
    id: integer('id').primaryKey(),
    at: integer('at_ms').notNull(),
    source: text('source').$type<SentSource>().notNull(),
    task: text('task'),
    to: text('to').notNull().default(''),
    title: text('title').notNull().default(''),
    text: text('text').notNull().default(''),
    files: jsonColumn('files', z.array(z.string())).notNull(),
    link: text('link').notNull().default(''),
    ok: integer('ok', { mode: 'boolean' }).notNull().default(true),
    channel: text('channel'),
    ts: text('ts'),
    thread: text('thread'),
    why: text('why').notNull().default(''),
  },
  (t) => [
    index('messages_at').on(t.at),
    index('messages_source').on(t.source, t.at),
    index('messages_ts').on(t.channel, t.ts),
    index('messages_task').on(t.task, t.at),
  ],
);

// The companion's own state, one JSON document per key; the hub ignores it.
export const store = sqliteTable('store', {
  key: text('key').primaryKey(),
  value: jsonColumn('value', jsonValue).notNull(),
  updated: integer('updated_ms'),
});

// What this database's TS migrations did (one row per one-time step), beside Drizzle's own table.
export const meta = sqliteTable('meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  at: integer('at_ms').notNull(),
});

// --- config.db (the hub writes, the companion reads; rollback journal, so a read-only reader needs no -shm) ----------

// Where one kind of notice to the owner goes (policy.ts; no row: where the work started).
export const noticePrefs = sqliteTable('notice_prefs', {
  kind: text('kind').primaryKey(),
  dest: text('dest').notNull(),
  updated: integer('updated_ms').notNull(),
  by: text('by').notNull().default(''),
});

// A routing rule (policy.ts Rule): when work matches, then an action; ordered by position.
export const routingRules = sqliteTable('routing_rules', {
  id: text('id').primaryKey(),
  position: integer('position').notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  // a saved rule that no longer fits policy.ts is read as it is, to show it as broken
  match: jsonColumn('match', Json).notNull(),
  action: jsonColumn('action', Json).notNull(),
  note: text('note').notNull().default(''),
  updated: integer('updated_ms').notNull(),
  by: text('by').notNull().default(''),
});

// The owner's standing instructions: 'companion' (everywhere) or one app's.
export const instructions = sqliteTable('instructions', {
  scope: text('scope').primaryKey(),
  text: text('text').notNull().default(''),
  updated: integer('updated_ms').notNull(),
  by: text('by').notNull().default(''),
});

// --- the rows' shapes ------------------------------------------------------------------------------------------

// What the hub gets of a ledger item's data: these fields, and its attachments without their paths; never cards,
// drafts' markup or file paths.
export const SHOWN_ITEM_FIELDS = [
  'by',
  'to',
  'label',
  'text',
  'files',
  'private',
  'note',
  'ref',
  'action',
  'details',
  'side',
  'question',
  'where',
  'history',
] as const;

export function shownItem(data: Json): Json {
  const out: Json = {};
  for (const f of SHOWN_ITEM_FIELDS) {
    const v = data[f];
    if (v === undefined || v === '' || (Array.isArray(v) && !v.length)) continue;
    out[f] = v;
  }
  // the chat app a message to people went out on, when not the task's own
  const post = data['post'];
  const app = typeof post === 'object' && post !== null ? (post as Json)['app'] : undefined;
  if (typeof app === 'string' && app) out['app'] = app;
  const files = data['attachments'];
  if (Array.isArray(files) && files.length)
    out['attachments'] = (files as Json[]).map((a) => ({ name: a['name'], state: a['state'], note: a['note'] }));
  return out;
}

export type LineKind = 'person' | 'owner' | 'companion' | 'app';
export type LineState = 'said' | 'edited' | 'deleted';
export type LineSide = 'thread' | 'private';

export interface LineData {
  ts: string;
  who: string;
  kind: LineKind;
  avatar: string;
  app: string;
  where: string;
  text: string;
  files: string[];
  state: LineState;
  link: string;
  side: LineSide;
  markup: 'markdown' | 'slack';
}

export interface LineRow {
  id: string;
  task: string;
  at: number;
  data: LineData;
}

export interface Voter {
  name: string;
  avatar: string;
}

export interface PollOption {
  label: string;
  votes: number;
  voters: Voter[];
}

export interface PollRow {
  id: string;
  task: string;
  open: boolean;
  closes: number;
  closed: number | null;
  question: string;
  channel: string;
  link: string;
  multiple: boolean;
  options: PollOption[];
}

export interface Label {
  name: string;
  color: string;
}

export type Ci = 'passing' | 'failing' | 'running' | '';

export interface OpenPull {
  id: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  draft: boolean;
  author: string;
  avatar: string;
  labels: Label[];
  additions: number;
  deletions: number;
  created: string;
  updated: string;
  head: string;
  ci: Ci;
}

export const Counts = z.object({
  findings: z.number(),
  blocking: z.number(),
  open: z.number(),
  open_blocking: z.number(),
  qa: z.string(),
});
export type Counts = z.infer<typeof Counts>;

export const ShownFinding = z.object({
  title: z.string(),
  severity: z.string(),
  lane: z.string(),
  path: z.string(),
  line: z.number().nullable(),
  start_line: z.number().nullable(),
  body: z.string(),
  link: z.string(),
  excerpt: z.string().optional(),
});
export type ShownFinding = z.infer<typeof ShownFinding>;

export const ShownQa = z.object({ verdict: z.string(), text: z.string(), url: z.string() });
export type ShownQa = z.infer<typeof ShownQa>;

export const Detail = z.object({ findings: z.array(ShownFinding), qa: ShownQa, review_url: z.string() });
export type Detail = z.infer<typeof Detail>;

export const RunPos = z.object({ n: z.number(), of: z.number(), done: z.boolean() });
export type RunPos = z.infer<typeof RunPos>;

// How a review was sized: its size, who sized it, the lead's model, how often Opus advised it and how many finding lanes
// ran (0: one pass, no children).
export const ShownPlan = z.object({
  complexity: z.string(),
  risk: z.boolean(),
  guard: z.boolean(),
  sized: z.string(), // the tier that sized it (quick, standard, deep), fixed when the owner fixed one, or none when none could
  reviewer: z.string(),
  mode: z.literal('orchestrator').optional(), // the deep lead delegating down; absent: the ladder
  advised: z.number().optional(),
  escalations: z.array(z.string()).optional(), // each climb to deep or the top model, with who asked and why
  lanes: z.number(),
  models: z.string(), // "lead low · Haiku/low context · lanes Haiku/low c, Sonnet/low a d · Sonnet/low verify"
});
export type ShownPlan = z.infer<typeof ShownPlan>;

// A PR's latest review on the hub's list; queued/reviewing come from its review job.
export const PullReview = z.object({
  plan: ShownPlan.optional(),
  status: z.enum([...TASK_STATUSES, 'queued']).optional(),
  outcome: z.string().optional(),
  task: z.string().optional(),
  head: z.string().optional(),
  at: z.string().optional(),
  url: z.string().optional(),
  counts: Counts.optional(),
  resumes_at: z.number().nullable().optional(), // epoch ms
  signin: z.boolean().optional(), // paused until the agent's model sign-in works again, not for a usage limit
  detail: Detail.optional(),
  run: RunPos.optional(),
  job: z.string().optional(), // its review job's id: the hub reads its state (waiting, retrying, failed) from the jobs API
  wait: z.object({ why: z.string(), since: z.number() }).optional(), // while it waits: why and since when (epoch ms)
});
export type PullReview = z.infer<typeof PullReview>;

export interface PullRow extends OpenPull {
  review: PullReview | null;
}

// A decision as the companion and the hub handle it: at in epoch ms; task: its task's id, '' when none.
export interface DecisionRow {
  id: string;
  kind: DecisionKind;
  state: DecisionState;
  at: number;
  title: string;
  body: string;
  who: string;
  task: string;
  yes: string;
  no: string;
  result: string;
  change: boolean;
}

export interface Choice {
  value: string;
  label: string;
  help?: string;
}

// One setting in settings-schema.json (the hub renders it).
export interface Field {
  key: string;
  label: string;
  help: string;
  type: 'choice' | 'bool' | 'text' | 'people' | 'links' | 'places';
  default: unknown;
  options?: Choice[];
  when?: Record<string, string[]>;
  source?: 'channels' | 'github_people' | 'github_repos';
  group?: 'who' | 'reviews' | 'posts' | 'vacation' | 'advanced';
}

export interface ConfigSnapshot {
  notices: Record<string, string>;
  rules: Json[];
  instructions: Record<string, string>;
}

export interface Channel {
  id: string;
  name: string;
  member: boolean;
  app?: string;
}

export interface GithubUser {
  login: string;
  avatar: string;
}

export interface GithubStatus {
  ready: boolean;
  bot: string;
  accounts: string[];
  at: number;
  error: string;
}

export interface GithubBeat extends GithubStatus {
  people: GithubUser[];
  repos: string[];
}

// heartbeat.json
export interface Heartbeat {
  name?: string;
  agent?: string;
  at?: number;
  since?: number;
  connected?: boolean;
  app?: string;
  apps?: string[];
  connections?: Record<string, boolean>;
  mode?: string;
  workspace?: string;
  channels?: Channel[];
  people?: { id: string; name: string; avatar: string }[];
  zone?: string; // the owner's time zone (their Slack profile's), for the end of vacation mode
  github?: GithubBeat;
  agent_up?: boolean;
}

// The launcher's status.json (it keeps its own literals: it imports nothing of ours)
export interface RunnerStatus {
  name?: string;
  state?: 'installing' | 'starting' | 'not configured' | 'running' | 'failed' | 'stopped';
  since?: number;
  heartbeat?: number | null;
  version?: string;
  error?: string;
  updated?: number;
}

export type WhatsappLinkState = 'qr' | 'code' | 'failed';

// whatsapp-link.json: what the hub shows the owner to link their phone
export interface WhatsappLink {
  state: WhatsappLinkState;
  qr?: string;
  code?: string;
  expires?: number;
  error?: string;
  at?: number;
}

export const WHATSAPP_LINK = 'whatsapp-link.json';
