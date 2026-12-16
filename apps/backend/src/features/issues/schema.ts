// Docket's issues and what hangs on one: its labels, relations, links, followers, history, and the Linear cycles and
// milestones it is in. Times are epoch milliseconds.
import { Actor, MOVE_CAUSES, type MoveCause, type Priority } from '@agentlab/core/docket-model';
import { jsonColumn } from '@agentlab/platform/utils/json-column';
import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
  type AnySQLiteColumn,
} from 'drizzle-orm/sqlite-core';
import { z } from 'zod';
import { oneOf } from '@/core/utils/schema.ts';
import { boards, labels, projects, statuses } from '@/features/boards/index.ts';

export interface Cycle {
  id: string;
  number: number;
  name: string;
  starts: string;
  ends: string;
}

export const LinkPr = z.object({
  repo: z.string(),
  number: z.number(),
  state: z.string(), // open, draft, merged, closed ('' : not known)
});
export type LinkPr = z.infer<typeof LinkPr>;

// An issue of Linear's that is not on the board, as a relation or a parent shows it.
export const LinearRef = z.object({
  id: z.string(),
  identifier: z.string(),
  title: z.string(),
  url: z.string(),
  state: z.string(), // the state's name
  type: z.string(), // the state's type
});
export type LinearRef = z.infer<typeof LinearRef>;

// ask: its agent's owner says Start first (the board says so, or someone else readied it);
// wip: the agent already runs as many as the board allows, so it starts when one ends;
// blocked: an open issue blocks it, so it starts when the last of them closes
export interface PendingStart {
  state: 'ask' | 'wip' | 'blocked';
  by: string; // the actor key that readied it
  at: number;
  why: string; // as it read when asked; an ask with `about` is told from it afresh, with names as they are now
  // why it asks: someone else readied it (`who` did), someone else wrote its text (`who`, '' when unknown), or the board
  about?: { reason: 'readied' | 'text' | 'board'; who: string };
}

// The title and description as a person last wrote or OK'd them: an agent runs an issue unasked only on its owner's.
export const Approved = z.object({
  by: z.string(), // the person's email
  text: z.string(), // the title, a newline, the description
});
export type Approved = z.infer<typeof Approved>;

const board = () =>
  text()
    .notNull()
    .references(() => boards.id, { onDelete: 'cascade' });

// Linear's cycles and project milestones the board's issues are in, read-only: kept once, by Linear's id.
export const cycles = sqliteTable(
  'cycles',
  {
    id: text().primaryKey(),
    board: board(),
    linearId: text('linear_id').notNull(),
    number: integer().notNull(),
    name: text().notNull(),
    startsMs: integer('starts_ms').notNull(),
    endsMs: integer('ends_ms').notNull(),
  },
  (t) => [uniqueIndex('cycles_linear').on(t.board, t.linearId)],
);

export const milestones = sqliteTable(
  'milestones',
  { id: text().primaryKey(), board: board(), linearId: text('linear_id').notNull(), name: text().notNull() },
  (t) => [uniqueIndex('milestones_linear').on(t.board, t.linearId)],
);

export const START_STATES = ['', 'ask', 'wip', 'blocked'] as const;
export const START_ABOUTS = ['', 'readied', 'text', 'board'] as const;

export const issues = sqliteTable(
  'issues',
  {
    id: text().primaryKey(),
    board: board(),
    number: integer().notNull(),
    title: text().notNull(),
    body: text().notNull().default(''),
    status: text()
      .notNull()
      .references(() => statuses.id),
    position: real().notNull(),
    priority: integer().$type<Priority>().notNull().default(0),
    project: text().references(() => projects.id, { onDelete: 'set null' }),
    estimate: integer(),
    dueMs: integer('due_ms'), // the due day's UTC midnight
    parent: text().references((): AnySQLiteColumn => issues.id, { onDelete: 'set null' }),
    // who it is for: a person (assignee_person), or an agent (assignee_agent), maybe in a companion's role
    assigneeKind: text('assignee_kind').$type<'' | Actor['kind']>().notNull().default(''),
    assigneePerson: text('assignee_person').notNull().default(''),
    assigneeAgent: text('assignee_agent').notNull().default(''),
    assigneeCompanion: text('assignee_companion').notNull().default(''),
    creator: jsonColumn('creator', Actor).notNull(),
    part: text().notNull().default(''), // the later part of a run's plan it holds ("<run>-part-<n>", '' : none)
    // a run not started yet: why it waits ('' : nothing waits), who readied it and when
    startState: text('start_state').$type<(typeof START_STATES)[number]>().notNull().default(''),
    startBy: text('start_by').notNull().default(''),
    startMs: integer('start_ms').notNull().default(0),
    startWhy: text('start_why').notNull().default(''),
    startAbout: text('start_about').$type<(typeof START_ABOUTS)[number]>().notNull().default(''),
    startAboutWho: text('start_about_who').notNull().default(''),
    approved: jsonColumn('approved', Approved),
    archived: integer({ mode: 'boolean' }).notNull().default(false),
    created: integer('created_ms').notNull(),
    updated: integer('updated_ms').notNull(),
    entered: integer('entered_ms').notNull(),
    cycle: text().references(() => cycles.id, { onDelete: 'set null' }),
    milestone: text().references(() => milestones.id, { onDelete: 'set null' }),
  },
  (t) => [
    uniqueIndex('issues_number').on(t.board, t.number),
    index('issues_board').on(t.board, t.status),
    index('issues_parent').on(t.parent),
    index('issues_project').on(t.project),
    index('issues_cycle').on(t.cycle),
    index('issues_milestone').on(t.milestone),
    index('issues_part')
      .on(t.part)
      .where(sql`"part" <> ''`),
    index('issues_assignee')
      .on(t.assigneeAgent, t.status)
      .where(sql`"archived" = 0`),
    index('issues_start')
      .on(t.startState)
      .where(sql`"start_state" <> '' and "archived" = 0`),
    oneOf('issues_assignee_kind', t.assigneeKind, ['', 'person', 'agent']),
    oneOf('issues_start_state', t.startState, START_STATES),
    oneOf('issues_start_about', t.startAbout, START_ABOUTS),
  ],
);

const ofIssue = () =>
  text()
    .notNull()
    .references(() => issues.id, { onDelete: 'cascade' });

export const issueLabels = sqliteTable(
  'issue_labels',
  {
    issue: ofIssue(),
    label: text()
      .notNull()
      .references(() => labels.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.issue, t.label] }), index('issue_labels_label').on(t.label)],
);

// The keys an issue had on boards it was moved from (ENG-12): they still find it.
export const redirects = sqliteTable('redirects', { key: text().primaryKey(), issue: ofIssue() }, (t) => [
  index('redirects_issue').on(t.issue),
]);

// One end may be an issue of Linear's not on the board: its side is '' and `ref` says which.
export const relations = sqliteTable(
  'relations',
  {
    id: text().primaryKey(),
    issue: text().notNull(), // the one that blocks, or is the duplicate; '' when only Linear has it
    type: text().$type<'blocks' | 'related' | 'duplicate'>().notNull(),
    to: text().notNull(),
    ref: jsonColumn('ref', LinearRef),
    linearId: text().notNull().default(''),
    gone: integer({ mode: 'boolean' }).notNull().default(false), // removed here; Linear's goes on the next push
  },
  (t) => [index('relations_issue').on(t.issue), index('relations_to').on(t.to)],
);

// An issue's links: pull requests and other URLs, as Linear's attachments.
export const links = sqliteTable(
  'links',
  {
    id: text().primaryKey(),
    issue: ofIssue(),
    url: text().notNull(),
    title: text().notNull().default(''),
    pr: jsonColumn('pr', LinkPr), // a GitHub pull request
    by: text().notNull(), // an actor key, or linear
    at: integer('at_ms').notNull(),
    linearId: text().notNull().default(''),
    gone: integer({ mode: 'boolean' }).notNull().default(false), // removed here; Linear's goes on the next push
  },
  (t) => [index('links_issue').on(t.issue)],
);

export const subscribers = sqliteTable(
  'subscribers',
  { issue: ofIssue(), email: text().notNull(), on: integer({ mode: 'boolean' }).notNull() },
  (t) => [primaryKey({ columns: [t.issue, t.email] })],
);

export const history = sqliteTable(
  'history',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    issue: ofIssue(),
    at: integer('at_ms').notNull(),
    kind: text().notNull(),
    by: text().notNull(),
    from: text().notNull().default(''),
    to: text().notNull().default(''),
    detail: text().notNull().default(''),
    linearId: text().notNull().default(''), // an entry of Linear's history it came from
    cause: text().$type<'' | MoveCause>().notNull().default(''), // a move's: who or what moved it ('' : not a move)
  },
  (t) => [
    index('history_issue').on(t.issue, t.at),
    index('history_linear').on(t.linearId),
    oneOf('history_cause', t.cause, ['', ...MOVE_CAUSES]),
  ],
);

// --- the issue's Linear link and the ledger of what was sent -------------------------------------------------------

export interface LinearSync {
  state: '' | 'ok' | 'pending' | 'error';
  note: string;
}

export const SYNC_STATES = ['ok', 'pending', 'error'] as const;

// An issue's link to Linear: the Linear issue it is (none yet while its first push waits) and where its sync stands.
// No row: the issue never touched Linear.
export const issueLinear = sqliteTable(
  'issue_linear',
  {
    issue: text()
      .primaryKey()
      .references(() => issues.id, { onDelete: 'cascade' }),
    linearId: text('linear_id'),
    linearKey: text('linear_key'), // Linear's identifier (ENG-12); a rename in Linear is written here and nowhere else
    url: text(),
    seenMs: integer('seen_ms').notNull().default(0), // Linear's updatedAt when last pulled or pushed
    sync: text().$type<(typeof SYNC_STATES)[number]>().notNull().default('ok'),
    note: text().notNull().default(''),
    rev: integer().notNull().default(0), // grows with each change waiting to go: a push settles only the one it read
    assigneeId: text('assignee_id'), // Linear's assignee when they are not on the board
    assigneeName: text('assignee_name'),
    assigneeEmail: text('assignee_email'),
    assigneeAvatar: text('assignee_avatar'),
    parentId: text('parent_id'), // a parent in Linear that is not on the board
    parentKey: text('parent_key'),
    parentTitle: text('parent_title'),
    parentUrl: text('parent_url'),
    parentState: text('parent_state'),
    parentType: text('parent_type'),
  },
  (t) => [
    index('issue_linear_id').on(t.linearId),
    index('issue_linear_key').on(t.linearKey),
    oneOf('issue_linear_sync', t.sync, SYNC_STATES),
  ],
);

// Every value Docket sent to Linear and when, with Linear's own clock for it: a pulled change equal to one of these, no
// newer than its remote time, is Docket's own echo (or older than it), never someone's move.
export const linearPushes = sqliteTable(
  'linear_pushes',
  {
    issue: ofIssue(),
    field: text().notNull(),
    value: text().notNull(),
    pushedMs: integer('pushed_ms').notNull(),
    remoteUpdatedMs: integer('remote_updated_ms').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.issue, t.field, t.pushedMs] }),
    index('linear_pushes_recent').on(t.issue, t.field, sql`${t.pushedMs} desc`),
  ],
);
