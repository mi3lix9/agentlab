// Docket's boards and what a board holds as a whole: its pipeline settings, statuses, labels, projects, saved views,
// members, invitations and the agents its members gave it.
import type { BoardKind, BoardRole, EstimateScale, StatusRole, StatusType } from '@agentlab/core/docket-model';
import { jsonColumn } from '@agentlab/platform/utils/json-column';
import { sql } from 'drizzle-orm';
import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { z } from 'zod';
import { oneOf } from '@/core/utils/schema.ts';

export interface PipelineSettings {
  on: boolean;
  start: 'auto' | 'ask';
  plans: 'always' | 'risky' | 'never';
  merge: 'ask' | 'low_risk' | 'never';
  rounds: number;
  wip: number;
  repo: string;
  agent?: string; // the board's default agent ('' : none)
  autoPickup?: boolean; // Ready issues nobody else has go to the default agent by themselves
}

export const boards = sqliteTable('boards', {
  id: text().primaryKey(),
  kind: text().$type<BoardKind>().notNull(),
  key: text().notNull().unique(),
  name: text().notNull(),
  description: text().notNull().default(''),
  owner: text().notNull(), // a private board's person; a team board's maker
  nextNumber: integer().notNull().default(1),
  estimates: text().$type<EstimateScale>().notNull().default('fibonacci'),
  archived: integer({ mode: 'boolean' }).notNull().default(false),
  created: integer('created_ms').notNull(),
});

const ofBoard = () =>
  text()
    .notNull()
    .references(() => boards.id, { onDelete: 'cascade' });

// A board's pipeline settings: how its agents start, plan, merge and how many runs at once.
export const boardPipeline = sqliteTable(
  'board_pipeline',
  {
    board: text()
      .primaryKey()
      .references(() => boards.id, { onDelete: 'cascade' }),
    on: integer({ mode: 'boolean' }).notNull(),
    start: text().$type<PipelineSettings['start']>().notNull(),
    plans: text().$type<PipelineSettings['plans']>().notNull(),
    merge: text().$type<PipelineSettings['merge']>().notNull(),
    rounds: integer().notNull(),
    wip: integer().notNull(),
    repo: text().notNull().default(''),
    agent: text().notNull().default(''), // the board's default agent ('' : none)
    autoPickup: integer('auto_pickup', { mode: 'boolean' }).notNull().default(false),
  },
  (t) => [
    oneOf('board_pipeline_start', t.start, ['auto', 'ask']),
    oneOf('board_pipeline_plans', t.plans, ['always', 'risky', 'never']),
    oneOf('board_pipeline_merge', t.merge, ['ask', 'low_risk', 'never']),
  ],
);

export const statuses = sqliteTable(
  'statuses',
  {
    id: text().primaryKey(),
    board: ofBoard(),
    name: text().notNull(),
    type: text().$type<StatusType>().notNull(),
    color: text().notNull(),
    position: real().notNull(),
    role: text().$type<StatusRole>(),
    linear: text().notNull().default(''),
  },
  (t) => [index('statuses_board').on(t.board)],
);

// A board's labels; an issue's are rows of issue_labels, so a rename or a removal reaches every issue.
export const labels = sqliteTable(
  'labels',
  { id: text().primaryKey(), board: ofBoard(), name: text().notNull(), color: text().notNull() },
  (t) => [uniqueIndex('labels_name').on(t.board, sql`lower(${t.name})`)],
);

export const projects = sqliteTable(
  'projects',
  {
    id: text().primaryKey(),
    board: ofBoard(),
    name: text().notNull(),
    repo: text().notNull().default(''),
    linear: text().notNull().default(''), // the Linear project it follows
  },
  (t) => [index('projects_board').on(t.board)],
);

export const views = sqliteTable(
  'views',
  {
    id: text().primaryKey(),
    board: ofBoard(),
    person: text().notNull(), // who made it
    shared: integer({ mode: 'boolean' }).notNull().default(false),
    name: text().notNull(),
    filters: jsonColumn('filters', z.record(z.string(), z.unknown())).notNull(),
    group: text().notNull().default(''),
    sort: text().notNull().default(''),
    layout: text().$type<'board' | 'list'>().notNull().default('board'),
  },
  (t) => [index('views_board').on(t.board)],
);

export const members = sqliteTable(
  'members',
  { board: ofBoard(), email: text().notNull(), role: text().$type<BoardRole>().notNull() },
  (t) => [primaryKey({ columns: [t.board, t.email] }), index('members_email').on(t.email)],
);

// someone @mentioned a person not on a team board: a board owner lets them in, or not
export const invites = sqliteTable(
  'invites',
  { board: ofBoard(), email: text().notNull(), by: text().notNull(), at: integer('at_ms').notNull() },
  (t) => [primaryKey({ columns: [t.board, t.email] })],
);

// a person gives their own agent a board they belong to; what it gets is capped by their role there
export const grants = sqliteTable(
  'grants',
  {
    board: ofBoard(),
    agent: text().notNull(),
    level: text().$type<'read' | 'work'>().notNull(),
    by: text().notNull(),
  },
  (t) => [primaryKey({ columns: [t.board, t.agent] }), index('grants_agent').on(t.agent)],
);

// --- the board's Linear sync: its settings, its teams and its long jobs ---------------------------------------------

export interface LinearSettings {
  on: boolean;
  team: string; // the team's id
  label: string; // '' : every issue of the team
  comments: boolean;
  state: 'off' | 'setup' | 'ok' | 'error';
  note: string;
  at: number; // the last pull that worked
  cursor: number; // Linear's updatedAt (ms) of the newest issue pulled
  teams: { id: string; key: string; name: string }[];
  by?: string; // the person whose key it is: Linear's "me" is them here
  me?: LinearPerson | null; // the key's own Linear user
  repaired?: number; // the re-sync of every linked issue that last ran to the end (REPAIR_VERSION)
  repair?: LinearRepair;
}

// A re-sync of every issue linked to Linear, as its job goes.
export interface LinearRepair {
  state: '' | 'running' | 'done' | 'error';
  done: number;
  total: number;
  changed: number; // issues it corrected
  at: number;
  note: string;
}

// Someone in Linear who is not on the board: kept on the issue as Linear has them, read-only.
export interface LinearPerson {
  id: string;
  name: string;
  email: string;
  avatar: string;
}

export const LINEAR_STATES = ['off', 'setup', 'ok', 'error'] as const;
export const LINEAR_JOB_KINDS = ['import', 'repair'] as const;
export const LINEAR_JOB_STATES = ['running', 'done', 'error'] as const;

// A board's Linear sync: its settings and how the sync stands. No row: never connected (the sync is off).
export const boardLinear = sqliteTable(
  'board_linear',
  {
    board: text()
      .primaryKey()
      .references(() => boards.id, { onDelete: 'cascade' }),
    on: integer({ mode: 'boolean' }).notNull().default(false),
    team: text().notNull().default(''), // the team's id
    label: text().notNull().default(''), // '' : every issue of the team
    comments: integer({ mode: 'boolean' }).notNull().default(false),
    state: text().$type<(typeof LINEAR_STATES)[number]>().notNull().default('off'),
    note: text().notNull().default(''),
    lastOkMs: integer('last_ok_ms').notNull().default(0), // the last pull that worked
    cursorMs: integer('cursor_ms').notNull().default(0), // Linear's updatedAt of the newest issue pulled
    keyBy: text('key_by').notNull().default(''), // the person whose key it is ('' : the board's owner)
    meId: text('me_id').notNull().default(''), // the key's own Linear user ('' : not asked yet)
    meName: text('me_name').notNull().default(''),
    meEmail: text('me_email').notNull().default(''),
    meAvatar: text('me_avatar').notNull().default(''),
    repaired: integer().notNull().default(0), // the re-sync of every linked issue that last ran to the end (REPAIR_VERSION)
  },
  (t) => [oneOf('board_linear_state', t.state, LINEAR_STATES)],
);

// The teams the board's key sees, as of when it was pasted.
export const boardLinearTeams = sqliteTable(
  'board_linear_teams',
  { board: ofBoard(), id: text().notNull(), key: text().notNull(), name: text().notNull() },
  (t) => [primaryKey({ columns: [t.board, t.id] })],
);

// A board's long jobs against Linear as they go (import or re-sync); the queue holds the job itself.
export const linearJobs = sqliteTable(
  'linear_jobs',
  {
    board: ofBoard(),
    kind: text().$type<(typeof LINEAR_JOB_KINDS)[number]>().notNull(),
    state: text().$type<(typeof LINEAR_JOB_STATES)[number]>().notNull(),
    done: integer().notNull().default(0),
    total: integer().notNull().default(0),
    changed: integer().notNull().default(0), // issues it corrected
    atMs: integer('at_ms').notNull(),
    note: text().notNull().default(''),
  },
  (t) => [
    primaryKey({ columns: [t.board, t.kind] }),
    oneOf('linear_jobs_kind', t.kind, LINEAR_JOB_KINDS),
    oneOf('linear_jobs_state', t.state, LINEAR_JOB_STATES),
  ],
);
