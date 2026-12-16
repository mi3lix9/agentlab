// runs.db's Docket runs: each run's record and the effects its moves owe (the agent owns a run's execution).
import { IssueBrief, IssueRef, toAgent } from '@agentlab/core/docket-link';
import { z } from 'zod';
import { jsonColumn } from '@agentlab/platform/utils/json-column';
import { sql } from 'drizzle-orm';
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { SavedRun } from './machine.ts';
import { StoredFacts } from './utils/facts.ts';
import { EFFECT_LANES, EFFECT_STATES, Owed } from './utils/owed.ts';

// What the dispatch's issue holds of Docket's copy of it (the dispatch is trimmed of these once Docket has given the issue
// back; the issue's ids, identifier and url stay): a run reads them from Docket where it uses them (utils/issue.ts).
export const ISSUE_CONTENT = ['title', 'body', 'labels', 'priority', 'board.key', 'board.name'] as const;

// A stored dispatch: the start-run input, its issue whole (tried first, so its content is kept) or trimmed to ids.
const StoredDispatch = toAgent.startRun.input.extend({ issue: z.union([IssueBrief, IssueRef]) });

// A Docket pipeline run in this agent: the service's dispatch and the machine's persisted snapshot. What is read from
// them (its stage, issue, board and project) is a generated column of the JSON that holds it, so each fact is stored
// once; its chats are in `chats` (run_id), not in the facts. Why a run is over and where it resumes to come from its
// stage and facts (utils/over.ts), never from a column.
export const runs = sqliteTable(
  'runs',
  {
    runId: text('run_id').primaryKey(),
    dispatch: jsonColumn('dispatch', StoredDispatch).notNull(), // toAgent.startRun's input, its issue maybe trimmed
    saved: jsonColumn('saved', SavedRun).notNull(), // the machine's stage and context
    facts: jsonColumn('facts', StoredFacts).notNull(), // its pull request, plan, notes (a row may lack a fact: factsFrom)
    stage: text('stage')
      .notNull()
      .generatedAlwaysAs(sql`json_extract(saved, '$.stage')`, { mode: 'virtual' }),
    issueId: text('issue_id').generatedAlwaysAs(sql`json_extract(dispatch, '$.issue.id')`, { mode: 'virtual' }),
    board: text('board').generatedAlwaysAs(sql`json_extract(dispatch, '$.issue.board.id')`, { mode: 'virtual' }),
    identifier: text('identifier').generatedAlwaysAs(sql`json_extract(dispatch, '$.issue.identifier')`, {
      mode: 'virtual',
    }),
    project: text('project').generatedAlwaysAs(sql`json_extract(facts, '$.project')`, { mode: 'virtual' }),
    // the issue as one key: Docket's id, or (from a Docket before ids) its board and identifier
    issueKey: text('issue_key').generatedAlwaysAs(
      sql`coalesce(json_extract(dispatch, '$.issue.id'), json_extract(dispatch, '$.issue.board.id') || '/' || json_extract(dispatch, '$.issue.identifier'))`,
      {
        mode: 'virtual',
      },
    ),
    updatedMs: integer('updated_ms').notNull(),
  },
  (t) => [
    index('runs_updated').on(t.updatedMs),
    index('runs_board_updated').on(t.board, t.updatedMs),
    index('runs_issue_key').on(t.issueKey, t.updatedMs, t.runId),
    index('runs_open').on(t.stage).where(sql.raw(`stage not in ('merged', 'stopped', 'failed')`)),
    index('runs_issue').on(t.issueId),
    index('runs_issue_ref').on(t.board, t.identifier),
  ],
);

// What a Docket run's moves owe, kept until done (utils/effects.ts): saved with the move that owes it, so a
// restart between deciding and doing does it then; each is idempotent under its key. A lane's rows are done in id order.
export const effects = sqliteTable(
  'effects',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    runId: text('run_id')
      .notNull()
      .references(() => runs.runId, { onDelete: 'cascade' }),
    key: text('key').notNull().unique(), // the effect's own: T3's command and message ids, Docket's report seq
    lane: text('lane', { enum: EFFECT_LANES }).notNull(),
    effect: jsonColumn('effect', Owed).notNull(),
    state: text('state', { enum: EFFECT_STATES }).notNull(),
    tries: integer('tries').notNull().default(0),
    dueMs: integer('due_ms').notNull().default(0), // not before
    why: text('why').notNull().default(''), // the last try's failure
    atMs: integer('at_ms').notNull(),
  },
  (t) => [index('effects_drain').on(t.runId, t.lane, t.state, t.id)],
);
