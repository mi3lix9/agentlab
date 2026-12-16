// The watches' tables in runs.db (the agent's Accounts app keeps them): a PR watch and its claims, checks, hits, notices, the
// connectors' sign-ins it saw and what the owner allowed (each allowed call and read with its signed approval).
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { jsonColumn } from '@agentlab/platform/utils/json-column';
import {
  CLAIM_STATES,
  Called,
  Evidence,
  FIX_STATES,
  NOTICE_KINDS,
  NoticeButton,
  SIGNIN_STATES,
  WATCH_STATES,
  WatchLog,
  WatchView,
} from '@agentlab/core/watch';
import { z } from 'zod';
import { ClaimContext } from './claim.machine.ts';
import { FixContext } from './fix.machine.ts';
import { SigninContext } from './signin.machine.ts';
import { Ask, CheckOut, Claim, Plan, ReadTools, RepoConfig, Shown } from './utils/spec.ts';
import { WatchContext } from './watch.machine.ts';

// A PR watch: the PR and its way to production so far, where it was asked from (its notices go there; null: nowhere,
// the hub and its T3 chat show it), its machine's state and context (watch.machine.ts), its T3 chat, the release
// signal it runs with, and who did what.
export const watches = sqliteTable(
  'watches',
  {
    id: text('id').primaryKey(),
    repo: text('repo').notNull(),
    number: integer('number').notNull(),
    title: text('title').notNull().default(''),
    url: text('url').notNull().default(''),
    pr: jsonColumn('pr', WatchView.shape.pr).notNull().default({ openedAt: 0, mergedAt: 0, review: '', checks: '' }),
    called: jsonColumn('called', Called.nullable()), // null: started in T3 or on the hub
    by: text('by').notNull(), // who started it, in words
    state: text('state', { enum: WATCH_STATES }).notNull(),
    context: jsonColumn('context', WatchContext).notNull(),
    thread: text('thread').notNull().default(''),
    // the PRs started together share a batch: one plan sheet with one Allow (batch.ts); '' for one started alone
    batch: text('batch').notNull().default(''),
    // the model each of its chat's steps ran on (the exploration, the looks into claims), as T3 showed it
    models: jsonColumn('models', z.object({ explore: z.string(), look: z.string() }))
      .notNull()
      .default({ explore: '', look: '' }),
    config: jsonColumn('config', RepoConfig.nullable()),
    plan: jsonColumn('plan', Plan).notNull().default({ reads: [], watchFor: [] }),
    asks: jsonColumn('asks', z.array(Ask)).notNull().default([]), // a release tool not read-only it asks for
    answer: text('answer').notNull().default(''), // the owner's words on how they check production
    noSignal: jsonColumn('no_signal', z.array(z.string())).notNull().default([]),
    log: jsonColumn('log', z.array(WatchLog)).notNull().default([]),
    summary: text('summary').notNull().default(''),
    created: integer('created_ms').notNull(),
    updated: integer('updated_ms').notNull(),
  },
  (t) => [index('watches_state').on(t.state)],
);

// One claim of a watch's PR: what the exploration wrote down and its machine (claim.machine.ts).
export const watchClaims = sqliteTable(
  'watch_claims',
  {
    id: text('id').primaryKey(), // <watch>/<claim>
    watchId: text('watch_id')
      .notNull()
      .references(() => watches.id, { onDelete: 'cascade' }),
    spec: jsonColumn('spec', Claim).notNull(),
    state: text('state', { enum: CLAIM_STATES }).notNull(),
    context: jsonColumn('context', ClaimContext).notNull(),
  },
  (t) => [index('watch_claims_watch').on(t.watchId)],
);

// A watch's part of a check turn (utils/engine.ts check): the shared read-only chat it ran in, the window it looked at,
// what came back for it. The watches a turn covers each have a row of their own, with the turn's thread and run.
export const watchChecks = sqliteTable(
  'watch_checks',
  {
    id: text('id').primaryKey(), // <watch>/<at>
    watchId: text('watch_id')
      .notNull()
      .references(() => watches.id, { onDelete: 'cascade' }),
    turn: text('turn').notNull().default(''), // the id of the turn's first row; '' on a check from before checks were shared
    thread: text('thread').notNull(), // the check chat of the turn
    model: text('model').notNull().default(''),
    runId: text('run_id').notNull().default(''),
    from: integer('from_ms').notNull(), // the window it looked at
    at: integer('at_ms').notNull(),
    state: text('state', { enum: ['running', 'done', 'missed'] }).notNull(),
    why: text('why').notNull().default(''), // why it missed
    output: jsonColumn('output', CheckOut.nullable()),
  },
  (t) => [index('watch_checks_watch').on(t.watchId)],
);

// The PRs started together: the plan sheet's last ask, so it is posted once for what it shows (batch.ts).
export const watchBatches = sqliteTable('watch_batches', {
  id: text('id').primaryKey(),
  asked: text('asked').notNull().default(''), // the plan's hash the owner was last asked to allow
  created: integer('created_ms').notNull(),
});

// A check chat all the running watches share: when it opened and the read tools its primer names for each connector, so a
// later turn knows whether it still covers what the watches may read (utils/engine.ts sharedChat).
export const watchCheckChats = sqliteTable('watch_check_chats', {
  thread: text('thread').primaryKey(),
  opened: integer('opened_ms').notNull(),
  tools: jsonColumn('tools', ReadTools).notNull(),
});

// A claim a check saw not working, or something new it saw break: a wake triages it with the others waiting, later
// checks update it; its fix machine (fix.machine.ts) once a wake took it.
export const watchHits = sqliteTable(
  'watch_hits',
  {
    id: text('id').primaryKey(), // <watch>/claim/<claim> or <watch>/broke/<title hash>
    watchId: text('watch_id')
      .notNull()
      .references(() => watches.id, { onDelete: 'cascade' }),
    claim: text('claim').notNull().default(''), // the claim whose failure it is; '' for something new that broke
    isNew: integer('is_new', { mode: 'boolean' }).notNull().default(false), // never seen before release
    title: text('title').notNull(), // the check's words (the hub's), sent to chat apps only made plain
    why: text('why').notNull().default(''), // what the check saw
    severe: integer('severe', { mode: 'boolean' }).notNull().default(false),
    evidence: jsonColumn('evidence', z.array(Evidence)).notNull().default([]),
    first: integer('first_ms').notNull(),
    last: integer('last_ms').notNull(),
    woken: integer('woken', { mode: 'boolean' }).notNull().default(false), // a wake took it
    models: jsonColumn('models', z.object({ triage: z.string(), fix: z.string() }))
      .notNull()
      .default({ triage: '', fix: '' }),
    fixState: text('fix_state', { enum: FIX_STATES }),
    fixContext: jsonColumn('fix_context', FixContext),
  },
  (t) => [index('watch_hits_watch').on(t.watchId), index('watch_hits_fix').on(t.fixState)],
);

// A connector's sign-in as the watches see it (signin.machine.ts).
export const watchSignins = sqliteTable('watch_signins', {
  server: text('server').primaryKey(),
  state: text('state', { enum: SIGNIN_STATES }).notNull(),
  context: jsonColumn('context', SigninContext).notNull(),
  updated: integer('updated_ms').notNull(),
});

// What worked for a repository's last watch, kept for the next ones: its release signal and the exploration's notes.
export const watchRepos = sqliteTable('watch_repos', {
  repo: text('repo').primaryKey(),
  config: jsonColumn('config', RepoConfig).notNull(),
  by: text('by').notNull(),
  at: integer('at_ms').notNull(),
});
// The release calls the owner approved: one tool with its exact arguments in one repository (utils/spec.ts askKey). Each
// keeps the owner's signed Allow and everything it was shown with, so a row written any other way approves nothing.
export const watchTools = sqliteTable('watch_tools', {
  key: text('key').primaryKey(),
  repo: text('repo').notNull(),
  server: text('server').notNull(),
  tool: text('tool').notNull(),
  args: jsonColumn('args', z.record(z.string(), z.unknown())).notNull(),
  approval: text('approval').notNull(),
  plan: jsonColumn('plan', Shown).notNull(), // what the Allow showed
  by: text('by').notNull(),
  at: integer('at_ms').notNull(),
});
// A connector the owner allowed a repository's checks to read (its read tools, named in the plan), with the signed
// Allow that showed it.
export const watchReads = sqliteTable('watch_reads', {
  key: text('key').primaryKey(), // <repo> <server>
  repo: text('repo').notNull(),
  server: text('server').notNull(),
  approval: text('approval').notNull(),
  plan: jsonColumn('plan', Shown).notNull(),
  by: text('by').notNull(),
  at: integer('at_ms').notNull(),
});

// Each signed approval used once (utils/approval.ts): one seen again is refused.
export const watchApprovals = sqliteTable('watch_approvals', {
  id: text('id').primaryKey(),
  at: integer('at_ms').notNull(),
});

// A message for the owner, carried by the companion that was called (or the owner's routing when none): text only,
// never raw log lines or event payloads; buttons the owner presses come back as the watch's actions.
export const watchNotices = sqliteTable(
  'watch_notices',
  {
    id: text('id').primaryKey(),
    watchId: text('watch_id')
      .notNull()
      .references(() => watches.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: NOTICE_KINDS }).notNull(),
    text: text('text').notNull(),
    called: jsonColumn('called', Called.nullable()),
    buttons: jsonColumn('buttons', z.array(NoticeButton)).notNull().default([]),
    created: integer('created_ms').notNull(),
    taken: integer('taken_ms'), // the companion posted it
  },
  (t) => [index('watch_notices_watch').on(t.watchId), index('watch_notices_open').on(t.taken)],
);
