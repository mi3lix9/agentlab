// runs.db's runs, their chats' bindings and effects rows: reads and writes only.
import { and, asc, desc, eq, inArray, ne, notExists, notInArray, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { Context, Effect, Layer } from 'effect';
import { Database, type Writer } from '@/core/database.ts';
import { chats } from '@/features/chats/index.ts';
import type { Lane } from './utils/owed.ts';
import { OVER_STAGES } from './utils/over.ts';
import { noChats, ROLES, type Binding, type RunChats } from './utils/run-chats.ts';
import { effects, ISSUE_CONTENT, runs } from './schema.ts';

export type RunRecord = typeof runs.$inferSelect;
export type NewRun = typeof runs.$inferInsert;
export type EffectRow = typeof effects.$inferSelect;
export type NewEffect = Omit<typeof effects.$inferInsert, 'id'>;

// a run as the agent reads it
export type StoredRun = RunRecord & { chats: RunChats };
// what a read of several runs carries of each
export type RunSummary = Pick<RunRecord, 'runId' | 'dispatch' | 'facts' | 'stage'> & { chats: RunChats };

// the issue a dispatch names: Docket's id, or (from a Docket before ids) its board and identifier
export interface IssueRef {
  id: string | undefined;
  board: string;
  identifier: string;
}

export class RunsRepository extends Context.Service<
  RunsRepository,
  {
    readonly row: (runId: string) => Effect.Effect<StoredRun | undefined>;
    // the run and the runs of its issue (Docket names them in `earlier`; a Docket before ids is matched by board and
    // identifier), the newest first
    readonly ofIssue: (runId: string, issue: IssueRef, earlier: readonly string[]) => Effect.Effect<RunSummary[]>;
    // the newest run of each issue
    readonly newestPerIssue: () => Effect.Effect<RunSummary[]>;
    // the repository each other run of the board settled on, the newest first
    readonly projectsOnBoard: (runId: string, board: string) => Effect.Effect<string[]>;
    readonly insert: (run: NewRun) => Effect.Effect<void>;
    // the run's columns and its chats' bindings, in one transaction
    readonly save: (runId: string, columns: Partial<NewRun>, binding: Binding) => Effect.Effect<void>;
    // the run as saved with its new move, its chats and the effects it owes, in one transaction
    readonly commit: (
      runId: string,
      columns: Partial<NewRun>,
      binding: Binding,
      owed: readonly NewEffect[],
    ) => Effect.Effect<void>;
    // a run queued again: its record as saved, its chats, and what its old attempt still owed a chat or GitHub dropped,
    // in one
    readonly requeue: (runId: string, columns: Partial<NewRun>, binding: Binding) => Effect.Effect<void>;
    // the run's dispatch without its issue's content, once Docket has given it back; a run that has a chat and no
    // branch fact keeps it (the branch is then read from the title), and so does one whose issue has no id
    readonly trimIssue: (runId: string) => Effect.Effect<void>;
    // the next pending effect of the lane, in order
    readonly nextOwed: (runId: string, lane: Lane) => Effect.Effect<EffectRow | undefined>;
    readonly putOwed: (id: number, change: Partial<EffectRow>) => Effect.Effect<void>;
    // effects held after their tries ran out are pending again
    readonly releaseHeld: (runId: string) => Effect.Effect<void>;
    readonly pendingLanes: () => Effect.Effect<{ runId: string; lane: Lane }[]>;
    // the runs that are not over (stopped or merged)
    readonly going: () => Effect.Effect<string[]>;
    readonly stageOf: (runId: string) => Effect.Effect<string | undefined>;
  }
>()('agentlab/runs/RunsRepository', {
  make: Effect.gen(function* make() {
    const db = yield* Database;
    const summary = { runId: runs.runId, dispatch: runs.dispatch, facts: runs.facts, stage: runs.stage };
    // the chats bound to these runs, the oldest chat first so that a newer one of a purpose is the one read
    const boundChats = (runIds: readonly string[]): Map<string, RunChats> => {
      const found = new Map<string, RunChats>();
      if (!runIds.length) return found;
      const rows = db
        .select({ runId: chats.runId, threadId: chats.threadId, purpose: chats.purpose })
        .from(chats)
        .where(inArray(chats.runId, [...runIds]))
        .orderBy(asc(chats.createdMs), asc(chats.threadId))
        .all();
      for (const row of rows) {
        const role = ROLES.find((r) => r === row.purpose);
        if (!row.runId || !role) continue;
        const bound = found.get(row.runId) ?? noChats();
        bound[role] = row.threadId;
        found.set(row.runId, bound);
      }
      return found;
    };
    const withChats = <R extends { runId: string }>(rows: R[]) => {
      const bound = boundChats(rows.map((r) => r.runId));
      return rows.map((r) => ({ ...r, chats: bound.get(r.runId) ?? noChats() }));
    };
    // The run's chats are the ones `binding` names: each is bound with its purpose (a chat a run went back to leaves its
    // earlier run, which is over: a run read before that and saved after never takes it back), and one the run no
    // longer names is let go of.
    const bindChats = (tx: Writer, runId: string, binding: Binding) => {
      const wanted = ROLES.flatMap((purpose) =>
        binding.chats[purpose] ? [{ threadId: binding.chats[purpose], purpose }] : [],
      );
      const bound = tx
        .select({ threadId: chats.threadId, purpose: chats.purpose })
        .from(chats)
        .where(eq(chats.runId, runId))
        .all();
      const letGo = bound.filter((b) => !wanted.some((w) => w.threadId === b.threadId)).map((b) => b.threadId);
      if (letGo.length) tx.update(chats).set({ runId: null }).where(inArray(chats.threadId, letGo)).run();
      const owner = sql`(select ${runs.stage} from ${runs} where ${runs.runId} = ${chats.runId})`;
      const over = sql.join(
        OVER_STAGES.map((stage) => sql`${stage}`),
        sql`, `,
      );
      for (const w of wanted) {
        if (bound.some((b) => b.threadId === w.threadId && b.purpose === w.purpose)) continue;
        tx.insert(chats)
          .values({ ...w, runId, createdMs: binding.atMs })
          .onConflictDoUpdate({
            target: chats.threadId,
            set: { runId, purpose: w.purpose },
            setWhere: sql`${chats.runId} is null or ${chats.runId} = ${runId} or ${owner} in (${over})`,
          })
          .run();
      }
    };
    const dropOwed = (tx: Pick<typeof db, 'update'>, runId: string) =>
      tx
        .update(effects)
        .set({ state: 'dropped' })
        .where(
          and(
            eq(effects.runId, runId),
            inArray(effects.state, ['pending', 'held']),
            inArray(effects.lane, ['t3', 'gh']),
          ),
        )
        .run();
    return {
      row: (runId) =>
        Effect.sync(() => {
          const row = db.select().from(runs).where(eq(runs.runId, runId)).get();
          return row && { ...row, chats: boundChats([runId]).get(runId) ?? noChats() };
        }),
      ofIssue: (runId, issue, earlier) =>
        Effect.sync(() => {
          const same = issue.id
            ? inArray(runs.runId, [...earlier])
            : and(eq(runs.board, issue.board), eq(runs.identifier, issue.identifier));
          return withChats(
            db
              .select(summary)
              .from(runs)
              .where(or(eq(runs.runId, runId), same))
              .orderBy(desc(runs.updatedMs))
              .all(),
          );
        }),
      // a run is its issue's newest when no run of the issue is later (a tie goes to the larger id), by runs_issue_key
      newestPerIssue: () =>
        Effect.sync(() => {
          const later = alias(runs, 'later');
          return withChats(
            db
              .select(summary)
              .from(runs)
              .where(
                notExists(
                  db
                    .select({ one: sql`1` })
                    .from(later)
                    .where(
                      and(
                        eq(later.issueKey, runs.issueKey),
                        sql`(${later.updatedMs}, ${later.runId}) > (${runs.updatedMs}, ${runs.runId})`,
                      ),
                    ),
                ),
              )
              .orderBy(desc(runs.updatedMs))
              .all(),
          );
        }),
      projectsOnBoard: (runId, board) =>
        Effect.sync(() =>
          db
            .select({ project: runs.project })
            .from(runs)
            .where(and(ne(runs.runId, runId), eq(runs.board, board)))
            .orderBy(desc(runs.updatedMs))
            .all()
            .flatMap((r) => (typeof r.project === 'string' && r.project ? [r.project] : [])),
        ),
      insert: (run) => Effect.sync(() => void db.insert(runs).values(run).run()),
      save: (runId, columns, binding) =>
        Effect.sync(() => {
          db.transaction((tx) => {
            tx.update(runs).set(columns).where(eq(runs.runId, runId)).run();
            bindChats(tx, runId, binding);
          });
        }),
      commit: (runId, columns, binding, owed) =>
        Effect.sync(() => {
          db.transaction((tx) => {
            tx.update(runs).set(columns).where(eq(runs.runId, runId)).run();
            bindChats(tx, runId, binding);
            for (const e of owed) tx.insert(effects).values(e).onConflictDoNothing().run();
          });
        }),
      requeue: (runId, columns, binding) =>
        Effect.sync(() => {
          db.transaction((tx) => {
            tx.update(runs).set(columns).where(eq(runs.runId, runId)).run();
            bindChats(tx, runId, binding);
            dropOwed(tx, runId);
          });
        }),
      // one statement, so a run saved meanwhile (a requeue's new dispatch) is never overwritten by an older one
      trimIssue: (runId) =>
        Effect.sync(() => {
          const paths = sql.join(
            ISSUE_CONTENT.map((path) => sql`${`$.issue.${path}`}`),
            sql`, `,
          );
          db.run(sql`
            update ${runs} set dispatch = json_remove(dispatch, ${paths})
            where run_id = ${runId} and json_extract(dispatch, '$.issue.id') is not null
              and (coalesce(json_extract(facts, '$.branch'), '') <> ''
                or not exists (select 1 from ${chats} where ${chats.runId} = ${runId}))`);
        }),
      nextOwed: (runId, lane) =>
        Effect.sync(() =>
          db
            .select()
            .from(effects)
            .where(and(eq(effects.runId, runId), eq(effects.lane, lane), eq(effects.state, 'pending')))
            .orderBy(asc(effects.id))
            .limit(1)
            .get(),
        ),
      putOwed: (id, change) => Effect.sync(() => void db.update(effects).set(change).where(eq(effects.id, id)).run()),
      releaseHeld: (runId) =>
        Effect.sync(
          () =>
            void db
              .update(effects)
              .set({ state: 'pending', tries: 0, dueMs: 0 })
              .where(and(eq(effects.runId, runId), eq(effects.state, 'held')))
              .run(),
        ),
      pendingLanes: () =>
        Effect.sync(() =>
          db
            .select({ runId: effects.runId, lane: effects.lane })
            .from(effects)
            .where(eq(effects.state, 'pending'))
            .groupBy(effects.runId, effects.lane)
            .all(),
        ),
      going: () =>
        Effect.sync(() =>
          db
            .select({ runId: runs.runId })
            .from(runs)
            .where(notInArray(runs.stage, ['stopped', 'merged']))
            .all()
            .map((r) => r.runId),
        ),
      stageOf: (runId) =>
        Effect.sync(() => db.select({ stage: runs.stage }).from(runs).where(eq(runs.runId, runId)).get()?.stage),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
