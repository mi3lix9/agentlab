// A pipeline run of an issue as its agent last reported it (run_view), and what Docket asks of it (run_requests).
import {
  Ask,
  HaltShown,
  RESUME_TO,
  STOP_CAUSES,
  Stage,
  WAITS,
  type Halt,
  type ResumeTo,
  type RunWait,
  type StopCause,
} from '@agentlab/core/docket-model';
import { jsonColumn } from '@agentlab/platform/utils/json-column';
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { z } from 'zod';
import { oneOf } from '@/core/utils/schema.ts';
import { issues } from '@/features/issues/index.ts';

export type { RunAsk, RunHalt, RunPr } from '@/core/utils/docket-runs.ts';

export const REQUEST_KINDS = ['start', 'stop', 'decide', 'resume', 'steer'] as const;
export const REQUEST_CAUSES = ['person', 'board', 'unassigned', 'archived'] as const; // never Linear's own change
export const REQUEST_STATES = ['queued', 'sent', 'refused', 'done'] as const;

// A pipeline run of an issue on its assignee agent, as its agent last reported it: written by the report handler
// alone, in the order of the agent's `seq`. Three columns are Docket's own: `attempt` (what it asked of the agent),
// `merge_at_ms` (a merge's yes waits out its Undo) and `dismissed` (its owner left it).
export const runView = sqliteTable(
  'run_view',
  {
    id: text().primaryKey(),
    issueId: text('issue_id')
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    agent: text().notNull(),
    companionId: text('companion_id').notNull().default(''),
    attempt: integer().notNull(),
    stage: text().$type<Stage>().notNull(),
    detail: text().notNull().default(''),
    picked: text().notNull().default(''), // why the agent picked the repository ('' : the board or project named it)
    prRepo: text('pr_repo').notNull().default(''),
    prNumber: integer('pr_number').notNull().default(0),
    prUrl: text('pr_url').notNull().default(''), // '' : no pull request
    askKind: text('ask_kind').$type<'' | Ask>().notNull().default(''),
    askText: text('ask_text').notNull().default(''),
    askMs: integer('ask_ms').notNull().default(0),
    haltState: text('halt_state').$type<'' | Halt>().notNull().default(''), // a stopping, stopped or failed run's chats
    haltWhy: text('halt_why').notNull().default(''),
    haltMs: integer('halt_ms').notNull().default(0),
    waitKind: text('wait_kind').$type<'' | RunWait['why']>().notNull().default(''), // why a queued run has not started
    waitUntilMs: integer('wait_until_ms').notNull().default(0),
    waitAhead: integer('wait_ahead').notNull().default(0),
    resumeTo: text('resume_to').$type<ResumeTo>().notNull().default(''), // where an over run can be taken back to
    stopCause: text('stop_cause').$type<StopCause>().notNull().default(''),
    stopBy: text('stop_by').notNull().default(''), // the person (email) or the service that ended it
    seq: integer().notNull().default(0), // the newest report taken from the agent's outbox: an older one is ignored
    mergeAtMs: integer('merge_at_ms').notNull().default(0), // a merge's yes: when its Undo ends (0 : none pending)
    dismissed: integer({ mode: 'boolean' }).notNull().default(false),
    startedMs: integer('started_ms').notNull(),
    updatedMs: integer('updated_ms').notNull(),
  },
  (t) => [
    index('run_view_issue').on(t.issueId, t.startedMs),
    index('run_view_agent').on(t.agent, t.stage),
    oneOf('run_view_stage', t.stage, Stage.options),
    oneOf('run_view_ask_kind', t.askKind, ['', ...Ask.options]),
    oneOf('run_view_halt_state', t.haltState, ['', ...HaltShown.options]),
    oneOf('run_view_wait_kind', t.waitKind, ['', ...WAITS]),
    oneOf('run_view_resume_to', t.resumeTo, RESUME_TO),
    oneOf('run_view_stop_cause', t.stopCause, STOP_CAUSES),
  ],
);

// What a request carries besides its kind: a decide's ask and the text of the ask it answered, a stop that waits for
// its owner's yes, a steer's comment.
export const RequestPayload = z.looseObject({
  ask: Ask.optional(),
  askText: z.string().optional(),
  yes: z.boolean().optional(),
  text: z.string().optional(),
  waitsOwner: z.boolean().optional(),
  comment: z.string().optional(),
});
export type RequestPayload = z.infer<typeof RequestPayload>;

// What Docket asks of a run, a row each, by run id: its only write about a run's execution. The stage stays what the
// agent reported, and "stopping" on a card is an open stop shown over it. queued: waiting to be sent (a stop: to be
// OK'd by the agent's owner); sent: the agent has it; refused: it did not get through, or its owner said no (why);
// done: a report showed it taken.
export const runRequests = sqliteTable(
  'run_requests',
  {
    id: text().primaryKey(),
    runId: text('run_id')
      .notNull()
      .references(() => runView.id, { onDelete: 'cascade' }),
    kind: text().$type<(typeof REQUEST_KINDS)[number]>().notNull(),
    cause: text().$type<(typeof REQUEST_CAUSES)[number]>().notNull(),
    by: text().notNull(), // the actor key of whoever asked
    payload: jsonColumn('payload', RequestPayload).notNull(),
    state: text().$type<(typeof REQUEST_STATES)[number]>().notNull(),
    why: text().notNull().default(''),
    createdMs: integer('created_ms').notNull(),
    sentMs: integer('sent_ms').notNull().default(0),
  },
  (t) => [
    index('run_requests_open').on(t.runId, t.state),
    oneOf('run_requests_kind', t.kind, REQUEST_KINDS),
    oneOf('run_requests_cause', t.cause, REQUEST_CAUSES),
    oneOf('run_requests_state', t.state, REQUEST_STATES),
  ],
);
