// companion.db's tasks, their ledger items, the lines of a case's thread, reviews and decisions: reads and writes, no
// rules. (The hub reads the same tables through hub/index.ts, on its own read-only connection.)
import type { Phase } from '@agentlab/core/companion-model';
import type { DecisionRow, LineRow } from '@agentlab/platform/companion';
import { and, asc, eq, gte, inArray, ne, notInArray, sql } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { reviews } from '@/features/reviews/index.ts';
import {
  decisions,
  ledgerItemMsgs,
  ledgerItems,
  taskPrs,
  tasks,
  thread,
  type CardRow,
  type TaskKind,
} from './schema.ts';
import { cardColumns, lineInsert, recordColumns, recordOf, type ItemInsert } from './utils/columns.ts';
import { OPEN_ITEMS } from './utils/follow.ts';

export type ReviewRowV2 = typeof reviews.$inferInsert;

// A ledger item as stored: its row, with the messages it posted.
export type StoredItem = typeof ledgerItems.$inferSelect & { msgs: [string, string][] };

// A task the companion follows, as stored: its record, ledger and review.
export interface StoredTask {
  id: string;
  record: Record<string, unknown>;
  items: StoredItem[];
  review: typeof reviews.$inferSelect | null;
}

// A followed task's record, and whether a ledger item of it is open.
export interface TaskListing {
  id: string;
  record: Record<string, unknown>;
  openItems: boolean;
}

// A task that reviews a pull request, and when it started.
export interface ReviewOfPr {
  id: string;
  pr: string;
  start: string;
}

// A task's record to write: with its card when the companion has one for it (a new row gets the defaults otherwise), and
// the phase the card shows (the record's until it has one).
export interface TaskWrite {
  id: string;
  record: Record<string, unknown>;
  createdMs: number;
  card: CardRow | null;
  phase?: Phase;
}

// A ledger item's row and the messages it posted.
export interface ItemWrite {
  row: ItemInsert;
  msgs: [string, string][];
}

// What one save changed, written in one transaction.
export interface TasksBatch {
  tasks: TaskWrite[];
  gone: string[]; // task ids: their rows go, with their items, review and decisions
  items: ItemWrite[];
  goneItems: string[]; // ledger item ids
  reviews: ReviewRowV2[];
  goneReviews: string[]; // task ids
}

// The thread lines of a task's case that are all of its conversation: the ids of the rows to keep.
export interface LinesWhole {
  task: string;
  keep: string[];
}

export class TasksRepository extends Context.Service<
  TasksRepository,
  {
    readonly listing: Effect.Effect<TaskListing[]>;
    readonly stored: (ids: readonly string[]) => Effect.Effect<StoredTask[]>;
    readonly inThread: (channel: string, threadTs: string) => Effect.Effect<string[]>;
    readonly startedSince: (since: string) => Effect.Effect<string[]>;
    // every task that has a T3 chat: its id, kind and thread
    readonly chats: Effect.Effect<{ id: string; kind: TaskKind; thread: string }[]>;
    readonly withMessage: (channel: string, ts: string) => Effect.Effect<string[]>;
    readonly reviewsOf: (prIds: readonly string[]) => Effect.Effect<ReviewOfPr[]>;
    readonly save: (batch: TasksBatch) => Effect.Effect<void>;
    readonly cards: (rows: readonly CardRow[]) => Effect.Effect<void>;
    readonly decisions: (rows: readonly DecisionRow[]) => Effect.Effect<void>;
    readonly answered: Effect.Effect<DecisionRow[]>;
    readonly lines: (rows: readonly LineRow[], whole?: LinesWhole) => Effect.Effect<string[]>;
  }
>()('agentlab/tasks/TasksRepository', {
  make: Effect.gen(function* make() {
    const db = yield* Database;
    const now = () => Date.now();

    // Every followed task's record, with whether a ledger item of it is open: what decides which tasks are kept in memory,
    // read without their ledger, reviews or pull requests.
    const listing = Effect.sync((): TaskListing[] => {
      const open = new Set(
        db
          .selectDistinct({ id: ledgerItems.taskId })
          .from(ledgerItems)
          .where(inArray(ledgerItems.state, [...OPEN_ITEMS]))
          .all()
          .map((r) => r.id),
      );
      return db
        .select()
        .from(tasks)
        .where(eq(tasks.followed, true))
        .all()
        .map((r) => ({ id: r.id, record: recordOf(r, []), openItems: open.has(r.id) }));
    });

    // These followed tasks with their ledger and review.
    const stored = (ids: readonly string[]) =>
      Effect.sync((): StoredTask[] => {
        if (!ids.length) return [];
        const rows = db
          .select()
          .from(tasks)
          .where(and(eq(tasks.followed, true), inArray(tasks.id, [...ids])))
          .all();
        const prs = Map.groupBy(
          db
            .select()
            .from(taskPrs)
            .where(inArray(taskPrs.taskId, [...ids]))
            .orderBy(asc(taskPrs.taskId), asc(taskPrs.position))
            .all(),
          (p) => p.taskId,
        );
        const itemRows = db
          .select()
          .from(ledgerItems)
          .where(inArray(ledgerItems.taskId, [...ids]))
          .orderBy(asc(ledgerItems.taskId), asc(ledgerItems.seq))
          .all();
        const spots = Map.groupBy(
          itemRows.length
            ? db
                .select()
                .from(ledgerItemMsgs)
                .where(
                  inArray(
                    ledgerItemMsgs.itemId,
                    itemRows.map((i) => i.id),
                  ),
                )
                .orderBy(asc(ledgerItemMsgs.itemId), asc(ledgerItemMsgs.position))
                .all()
            : [],
          (m) => m.itemId,
        );
        const items = Map.groupBy(
          itemRows.map((i): StoredItem => ({ ...i, msgs: (spots.get(i.id) ?? []).map((m) => [m.channel, m.ts]) })),
          (i) => i.taskId,
        );
        const shown = new Map(
          db
            .select()
            .from(reviews)
            .where(inArray(reviews.taskId, [...ids]))
            .all()
            .map((r) => [r.taskId, r]),
        );
        return rows.map((r) => ({
          id: r.id,
          record: recordOf(
            r,
            (prs.get(r.id) ?? []).map((p) => p.url),
          ),
          items: items.get(r.id) ?? [],
          review: shown.get(r.id) ?? null,
        }));
      });

    // The followed tasks of a chat thread, whatever kind.
    const inThread = (channel: string, threadTs: string) =>
      Effect.sync((): string[] =>
        db
          .select({ id: tasks.id })
          .from(tasks)
          .where(and(eq(tasks.followed, true), eq(tasks.channel, channel), eq(tasks.thread_ts, threadTs)))
          .all()
          .map((r) => r.id),
      );

    // The followed tasks that started at or after this stamp (stamps sort as text).
    const startedSince = (since: string) =>
      Effect.sync((): string[] =>
        db
          .select({ id: tasks.id })
          .from(tasks)
          .where(and(eq(tasks.followed, true), gte(tasks.start, since)))
          .all()
          .map((r) => r.id),
      );

    const chats = Effect.sync(() =>
      db
        .select({ id: tasks.id, kind: tasks.kind, thread: tasks.threadId })
        .from(tasks)
        .where(ne(tasks.threadId, ''))
        .all(),
    );

    // The followed tasks with a message posted at this place of a chat.
    const withMessage = (channel: string, ts: string) =>
      Effect.sync((): string[] =>
        db
          .selectDistinct({ id: ledgerItems.taskId })
          .from(ledgerItemMsgs)
          .innerJoin(ledgerItems, eq(ledgerItems.id, ledgerItemMsgs.itemId))
          .innerJoin(tasks, eq(tasks.id, ledgerItems.taskId))
          .where(and(eq(tasks.followed, true), eq(ledgerItemMsgs.channel, channel), eq(ledgerItemMsgs.ts, ts)))
          .all()
          .map((r) => r.id),
      );

    // The reviews of these pull requests, each task's id with when it started (stamps sort as text).
    const reviewsOf = (prIds: readonly string[]) =>
      Effect.sync((): ReviewOfPr[] => {
        if (!prIds.length) return [];
        return db
          .select({ id: tasks.id, pr: reviews.reviewId, start: tasks.start })
          .from(reviews)
          .innerJoin(tasks, eq(tasks.id, reviews.taskId))
          .where(and(eq(tasks.followed, true), inArray(reviews.reviewId, [...prIds])))
          .all()
          .map((r) => ({ id: r.id, pr: r.pr ?? '', start: r.start ?? '' }));
      });

    const save = (batch: TasksBatch) =>
      Effect.sync(() => {
        const at = now();
        db.transaction((tx) => {
          for (const t of batch.tasks) {
            const card = t.card ? cardColumns(t.card) : {};
            const [record, prs] = recordColumns(t.record);
            const columns = { ...card, ...record, ...(record.phase || !t.phase ? {} : { phase: t.phase }) };
            tx.insert(tasks)
              .values({ createdMs: t.createdMs, ...columns, id: t.id, followed: true, updatedMs: at })
              .onConflictDoUpdate({ target: tasks.id, set: { ...columns, followed: true, updatedMs: at } })
              .run();
            tx.delete(taskPrs).where(eq(taskPrs.taskId, t.id)).run();
            if (prs.length)
              tx.insert(taskPrs)
                .values(prs.map((url, position) => ({ taskId: t.id, position, url })))
                .run();
          }
          if (batch.gone.length) tx.delete(tasks).where(inArray(tasks.id, batch.gone)).run();
          for (const { row, msgs } of batch.items) {
            const { id: _id, ...rest } = row;
            tx.insert(ledgerItems).values(row).onConflictDoUpdate({ target: ledgerItems.id, set: rest }).run();
            tx.delete(ledgerItemMsgs).where(eq(ledgerItemMsgs.itemId, row.id)).run();
            if (msgs.length)
              tx.insert(ledgerItemMsgs)
                .values(msgs.map(([channel, ts], position) => ({ itemId: row.id, position, channel, ts })))
                .run();
          }
          if (batch.goneItems.length) tx.delete(ledgerItems).where(inArray(ledgerItems.id, batch.goneItems)).run();
          for (const r of batch.reviews) {
            const { taskId: _taskId, ...rest } = r;
            tx.insert(reviews).values(r).onConflictDoUpdate({ target: reviews.taskId, set: rest }).run();
          }
          if (batch.goneReviews.length) tx.delete(reviews).where(inArray(reviews.taskId, batch.goneReviews)).run();
        });
      });

    const cards = (rows: readonly CardRow[]) =>
      Effect.sync(() => {
        const at = now();
        db.transaction((tx) => {
          for (const c of rows)
            tx.update(tasks)
              .set({ ...cardColumns(c), updatedMs: at })
              .where(eq(tasks.id, c.id))
              .run();
        });
      });

    // The decisions now: these rows (a task's only while its row is there), every other one gone.
    const writeDecisions = (rows: readonly DecisionRow[]) =>
      Effect.sync(() => {
        db.transaction((tx) => {
          const ids = rows.map((r) => r.id);
          if (ids.length) tx.delete(decisions).where(notInArray(decisions.id, ids)).run();
          else tx.delete(decisions).run();
          for (const r of rows) {
            const row = {
              taskId: sql<string | null>`(select ${tasks.id} from ${tasks} where ${tasks.id} = ${r.task})`,
              kind: r.kind,
              state: r.state,
              atMs: r.at,
              title: r.title,
              body: r.body,
              who: r.who,
              yes: r.yes,
              no: r.no,
              result: r.result,
              change: r.change,
            };
            tx.insert(decisions)
              .values({ id: r.id, ...row })
              .onConflictDoUpdate({ target: decisions.id, set: row })
              .run();
          }
        });
      });

    const answered = Effect.sync(() =>
      db
        .select()
        .from(decisions)
        .where(ne(decisions.state, 'waiting'))
        .orderBy(asc(decisions.atMs))
        .all()
        .map((r): DecisionRow => ({
          id: r.id,
          kind: r.kind,
          state: r.state,
          at: r.atMs,
          title: r.title,
          body: r.body,
          who: r.who,
          task: r.taskId ?? '',
          yes: r.yes,
          no: r.no,
          result: r.result,
          change: r.change,
        })),
    );

    // Upsert thread messages of the cases; with `whole`, the rows of that task but those in `whole.keep` are removed
    // (the ids removed come back).
    const lines = (rows: readonly LineRow[], whole?: LinesWhole) =>
      Effect.sync((): string[] => {
        const at = now();
        return db.transaction((tx) => {
          for (const r of rows) {
            const { id: _id, ...rest } = lineInsert(r, at);
            tx.insert(thread).values(lineInsert(r, at)).onConflictDoUpdate({ target: thread.id, set: rest }).run();
          }
          if (!whole) return [];
          const keep = new Set(whole.keep);
          const stale = tx
            .select({ id: thread.id })
            .from(thread)
            .where(eq(thread.task, whole.task))
            .all()
            .map((r) => r.id)
            .filter((id) => !keep.has(id));
          if (stale.length) tx.delete(thread).where(inArray(thread.id, stale)).run();
          return stale;
        });
      });

    return {
      listing,
      stored,
      inThread,
      startedSince,
      chats,
      withMessage,
      reviewsOf,
      save,
      cards,
      decisions: writeDecisions,
      answered,
      lines,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
