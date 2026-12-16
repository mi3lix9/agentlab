// The reviews feature's tables, each in the database of the process that keeps it: runs.db's handovers (a pull request
// handed to the owner's companion to review, kept by the agent's Accounts) and companion.db's reviews (the pull request
// a review task reviews and what it published) and pulls (the open ones), kept by the companion. All are made by their
// database's migrations.
import { Plan } from '@agentlab/platform/review/triage';
import { jsonColumn } from '@agentlab/platform/utils/json-column';
import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { z } from 'zod';
import { HANDOVER_STATES } from './handover.machine.ts';
import { Counts, Detail, Publish } from './utils/shapes.ts';

// The pull request a review task reviews and what it published: one per review task (its task's row, which it goes with,
// is in the migration's foreign key).
export const reviews = sqliteTable('reviews', {
  taskId: text('task_id').primaryKey(),
  reviewId: text('review_id'),
  repo: text('repo'),
  number: integer('number'),
  url: text('url'),
  head: text('head'),
  installation: integer('installation'),
  rereview: text('rereview'),
  author: text('author'),
  title: text('title'),
  askedBy: jsonColumn('asked_by', z.array(z.string())),
  published: text('published'),
  summary: text('summary'),
  plan: jsonColumn('plan', Plan),
  counts: jsonColumn('counts', Counts),
  detail: jsonColumn('detail', Detail),
  requestId: text('request_id'), // the request that asked for it: its trace's key until its task existed
  via: text('via'), // how it was asked: chat | hub | docket | agent
  rereviewOf: text('rereview_of'), // the task key of the earlier review of the same PR this one asks again
  handover: text('handover'), // the Docket hand-over it answers
  handedMs: integer('handed_ms'), // when its review.json was handed over
  publish: jsonColumn('publish', Publish), // what posting it on GitHub did
  refusedMs: integer('refused_ms'), // the newest review-guard refusal in its chat that the trace has recorded
});

// An open pull request the companion can review: the list is replaced on each re-read. A column of the PULL_FIELDS list of
// @agentlab/platform/companion holds a field of it (a nested value as JSON text).
export const pulls = sqliteTable('pulls', {
  id: text('id').primaryKey(),
  repo: text('repo').notNull(),
  number: integer('number').notNull(),
  updated: text('updated').notNull(),
  title: text('title'),
  url: text('url'),
  draft: integer('draft'),
  author: text('author'),
  avatar: text('avatar'),
  additions: integer('additions'),
  deletions: integer('deletions'),
  created: text('created'),
  head: text('head'),
  ci: text('ci'),
  review: text('review'),
});

// A pull request's labels, in the order GitHub lists them.
export const pullLabels = sqliteTable(
  'pull_labels',
  {
    pullId: text('pull_id')
      .notNull()
      .references(() => pulls.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    name: text('name').notNull(),
    color: text('color').notNull(),
  },
  (t) => [primaryKey({ columns: [t.pullId, t.position] })],
);

// A pull request handed to the owner's companion to review as its GitHub App (bridge handovers/handBack).
export const handovers = sqliteTable(
  'handovers',
  {
    id: text('id').primaryKey(), // run, attempt, kind and round: handing the same one back twice is a no-op
    runId: text('run_id').notNull(), // a run's id, or watch-<id> for a watch's review: no foreign key
    kind: text('kind', { enum: ['review'] }).notNull(), // review only: merges are the owner's, never a GitHub App's
    repo: text('repo').notNull(),
    number: integer('number').notNull(),
    state: text('state', { enum: HANDOVER_STATES }).notNull(), // its machine's (handover.machine.ts)
    verdict: text('verdict').notNull().default(''),
    summary: text('summary').notNull().default(''),
    url: text('url').notNull().default(''),
    head: text('head').notNull().default(''), // the commit its review was published at ('' : unknown)
    findings: integer('findings').notNull().default(0), // findings its review left open, blocking or not
    problem: text('problem').notNull().default(''),
    createdMs: integer('created_ms').notNull(),
    takenMs: integer('taken_ms'),
    taker: text('taker'), // the companion that took it: only it answers it
    answeredMs: integer('answered_ms'),
  },
  (t) => [index('handovers_run').on(t.runId, t.state), index('handovers_pr').on(t.repo, t.number)],
);

export type Handover = typeof handovers.$inferSelect;
export type NewHandover = typeof handovers.$inferInsert;
export type PullInsert = typeof pulls.$inferInsert;
