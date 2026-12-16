// The tasks feature's tables in companion.db (kept by the companion, read by the hub): tasks, their ledger items, the lines
// of a case's thread and decisions. A column in the *_FIELDS lists of @agentlab/platform/companion holds a record's field
// (a nested value as JSON text); the migrations make the tables, which these describe.
import type { DecisionKind, DecisionState, ItemKind, ItemState, Phase, RouteBy } from '@agentlab/core/companion-model';
import type { TaskStatus } from '@agentlab/platform/companion';
import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import type { PartyKind } from './utils/shapes.ts';

export type TaskKind = 'task' | 'errand' | 'review';

// A task: its record (what the companion keeps of it) and what the hub shows of it, one column per fact. A fact the card
// and the record both have is stored once, by the record's name: the thread, phase, source, title (the card's is the
// headline, else the title), party, project and route, the case summary's text, when it ended and when it resumes (a pause).
// Only what the card adds (CardRow) is written beside the record. Its ledger, review and decisions are rows of their own
// tables; the pull requests it mentions are task_prs.
export const tasks = sqliteTable(
  'tasks',
  {
    id: text('id').primaryKey(),
    kind: text('kind').$type<TaskKind>().notNull().default('task'),
    title: text('title').notNull().default(''),
    requester: text('requester').notNull().default(''),
    // the card's coarse state: phase, but 'working' while the case's poll is open; kept because the hub filters and counts by it
    status: text('status').$type<TaskStatus>().notNull().default('working'),
    waiting: text('waiting').notNull().default(''),
    // what the card says of how it went when `closed` doesn't say it ('': the closed line, without its emoji, does)
    outcome: text('outcome').notNull().default(''),
    party: text('party').$type<PartyKind>().notNull().default('owner'),
    partyUser: text('party_user'), // NULL: the record has no party
    phase: text('phase').$type<Phase | ''>().notNull().default(''),
    threadId: text('thread_id').notNull().default(''),
    chatLink: text('chat_link').notNull().default(''),
    source: text('source').notNull().default(''),
    caseLink: text('case_link').notNull().default(''),
    project: text('project').notNull().default(''),
    routeBy: text('route_by').$type<RouteBy | ''>().notNull().default(''),
    routeWhy: text('route_why').notNull().default(''),
    startedBy: text('started_by').notNull().default(''),
    via: text('via').notNull().default(''),
    approvedBy: text('approved_by').notNull().default(''),
    summary: text('summary').notNull().default(''), // the case summary's text
    summaryCount: integer('summary_count'), // NULL: the record has no summary
    summaryMs: integer('summary_ms'),
    copiedN: integer('copied_n'),
    copiedTotal: integer('copied_total'),
    clearingN: integer('clearing_n'),
    clearingTotal: integer('clearing_total'),
    resumesAtMs: integer('resumes_at_ms'), // when a usage-limit pause ends (the pause's own), NULL if unknown
    pausedMs: integer('paused_ms'), // NULL: not paused
    pausedRun: text('paused_run'),
    pausedWhy: text('paused_why').$type<'limit' | 'signin' | 'slot'>(),
    pausedToldMs: integer('paused_told_ms'),
    pausedCheckedMs: integer('paused_checked_ms'),
    retryState: text('retry_state').$type<'idle' | 'waiting' | 'sent'>(), // NULL: no retry
    retryCount: integer('retry_count'),
    retryMs: integer('retry_ms'),
    pollId: text('poll_id'),
    createdMs: integer('created_ms').notNull(),
    updatedMs: integer('updated_ms').notNull(),
    endedMs: integer('ended_ms'),
    followed: integer('followed', { mode: 'boolean' }).notNull().default(false),
    channel: text('channel'),
    thread_ts: text('thread_ts'),
    outbox: text('outbox'),
    trigger_ts: text('trigger_ts'),
    line: text('line'),
    start: text('start'),
    burst_start: text('burst_start'),
    seen: text('seen'),
    step_from: text('step_from'),
    asked: text('asked'),
    workers_said: integer('workers_said'),
    last_status: text('last_status'),
    last_status_ms: integer('last_status_ms'),
    quiet_since_ms: integer('quiet_since_ms'),
    options: text('options'),
    key: text('key'),
    moved: integer('moved'),
    audit: text('audit'),
    case: text('case'),
    turn: text('turn'),
    phases: text('phases'),
    items_rev: integer('items_rev'),
    question: integer('question'),
    preview: integer('preview'),
    seen_ts: text('seen_ts'),
    latest: text('latest'),
    closed: text('closed'),
    queue: text('queue'),
    down_since_ms: integer('down_since_ms'),
    source_ch: text('source_ch'),
    source_im: integer('source_im'),
    source_thread: text('source_thread'),
    what: text('what'),
    mirror: text('mirror'),
    owner_dm: text('owner_dm'),
    headline: text('headline'),
    model: text('model'),
    escalated: text('escalated'),
    stop_cause: text('stop_cause'),
    pause_closed: text('pause_closed'),
    sending_rules: text('sending_rules'), // NULL: the agent was told no version of the sending rules (before 0007)
  },
  (t) => [
    index('tasks_created').on(t.createdMs, t.id),
    index('tasks_party_phase').on(t.party, t.phase, t.createdMs),
    index('tasks_kind_status').on(t.kind, t.status),
    index('tasks_thread').on(t.threadId),
  ],
);

// What the hub shows of a task beyond its record's columns (the card). waiting: the owner's decision or answer it waits on,
// or 'signin' while paused for sign-in; startedBy: a name, '' for the owner; copied: messages copied into a case's copy
// thread of those in the colleague's (null outside cases); clearing: an old copy thread being deleted (null when none).
export type CardRow = Pick<
  typeof tasks.$inferSelect,
  | 'id'
  | 'kind'
  | 'requester'
  | 'status'
  | 'waiting'
  | 'outcome'
  | 'chatLink'
  | 'caseLink'
  | 'startedBy'
  | 'via'
  | 'approvedBy'
  | 'copiedN'
  | 'copiedTotal'
  | 'clearingN'
  | 'clearingTotal'
>;

// A task's pull requests (the urls it mentions, in the order it saw them).
export const taskPrs = sqliteTable(
  'task_prs',
  {
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    url: text('url').notNull(),
  },
  (t) => [primaryKey({ columns: [t.taskId, t.position] }), index('task_prs_url').on(t.url)],
);

// The messages a ledger item posted: the channel and the message's ts.
export const ledgerItemMsgs = sqliteTable(
  'ledger_item_msgs',
  {
    itemId: text('item_id')
      .notNull()
      .references(() => ledgerItems.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    channel: text('channel').notNull(),
    ts: text('ts').notNull(),
  },
  (t) => [primaryKey({ columns: [t.itemId, t.position] })],
);

// One message of a case's thread as it stands in the chat app; id '<task key>|<message ts>', the message's fields under
// the names of LINE_FIELDS.
export const thread = sqliteTable(
  'thread',
  {
    id: text('id').primaryKey(),
    task: text('task').notNull(),
    at: integer('at_ms').notNull(),
    updated: integer('updated_ms'),
    ts: text('ts'),
    who: text('who'),
    kind: text('kind'),
    avatar: text('avatar'),
    app: text('app'),
    where: text('where'),
    text: text('text'),
    files: text('files'),
    state: text('state'),
    link: text('link'),
    side: text('side'),
    markup: text('markup'),
  },
  (t) => [index('thread_task').on(t.task, t.at)],
);

// A ledger item: every message in and out of a task and what waits on the owner; id '<task id>#<seq>', the item's other
// fields (its history among them) under the names of ITEM_FIELDS.
export const ledgerItems = sqliteTable(
  'ledger_items',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    kind: text('kind').$type<ItemKind>().notNull(),
    state: text('state').$type<ItemState>().notNull(),
    atMs: integer('at_ms').notNull(),
    updatedMs: integer('updated_ms').notNull(),
    by: text('by'),
    to: text('to'),
    label: text('label'),
    text: text('text'),
    files: text('files'),
    private: integer('private'),
    first: integer('first'),
    ts: text('ts'),
    card: text('card'),
    ref: text('ref'),
    side: integer('side'),
    attachments: text('attachments'),
    after: text('after'),
    action: text('action'),
    md: text('md'),
    post: text('post'),
    where: text('where'),
    reply: text('reply'),
    details: text('details'),
    question: integer('question'),
    poll: text('poll'),
    raw_to: text('raw_to'),
    change: text('change'),
    note: text('note'),
    history: text('history'),
    safe: integer('safe'), // vacation mode: the agent called this reply safe to send without the owner's OK (before 0008: NULL)
    nudge: text('nudge'), // vacation mode's team watch: what a message to a teammate is about, as JSON (before 0009: NULL)
    approve: integer('approve'), // vacation mode: the owner asked to approve this reply first (before 0010: NULL)
    asker: text('asker'), // vacation mode: the person a reply to a sender answers (before 0011: NULL, the case's own party)
  },
  (t) => [index('ledger_items_task').on(t.taskId, t.seq), index('ledger_items_state').on(t.state, t.taskId)],
);

// Something waiting for the owner's yes or no, or how an answer from the hub turned out (kept a day).
export const decisions = sqliteTable(
  'decisions',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id').references(() => tasks.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<DecisionKind>().notNull(),
    state: text('state').$type<DecisionState>().notNull(),
    atMs: integer('at_ms').notNull(),
    title: text('title').notNull().default(''),
    body: text('body').notNull().default(''),
    who: text('who').notNull().default(''),
    yes: text('yes').notNull().default(''),
    no: text('no').notNull().default(''),
    result: text('result').notNull().default(''),
    change: integer('change', { mode: 'boolean' }).notNull().default(false),
  },
  (t) => [index('decisions_state').on(t.state, t.atMs)],
);
