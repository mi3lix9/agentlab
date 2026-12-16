// What the hub reads of the tasks in companion.db, on its own read-only connection (provided as the Database of the read).
import { LINE_FIELDS, fromColumns, itemFromRow, shownItem, type Json } from '@agentlab/platform/companion';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { ledgerItems, thread } from './schema.ts';

export const LINES_SHOWN = 400; // the newest lines of a case's thread the hub shows

export class TasksReaderRepository extends Context.Service<
  TasksReaderRepository,
  {
    // {task id: its ledger items as the hub may show them, oldest first}: every message in and out and what waits on the owner
    readonly itemsOf: (taskIds: string[]) => Effect.Effect<Map<string, Json[]>, never, Database>;
    // {task id: its case's thread as it stands in the chat app, oldest first}: the newest LINES_SHOWN of each
    readonly linesOf: (taskIds: string[]) => Effect.Effect<Map<string, Json[]>, never, Database>;
  }
>()('agentlab/tasks/TasksReaderRepository', {
  make: Effect.succeed({
    itemsOf: (taskIds) =>
      Effect.gen(function* itemsOf() {
        const db = yield* Database;
        const out = new Map<string, Json[]>();
        if (!taskIds.length) return out;
        const rows = db
          .select()
          .from(ledgerItems)
          .where(inArray(ledgerItems.taskId, taskIds))
          .orderBy(asc(ledgerItems.taskId), asc(ledgerItems.seq))
          .all();
        for (const row of rows) {
          const mine = out.get(row.taskId) ?? [];
          mine.push({
            ...shownItem(itemFromRow(row)),
            seq: row.seq,
            kind: row.kind,
            state: row.state,
            at: row.atMs,
          });
          out.set(row.taskId, mine);
        }
        return out;
      }),
    linesOf: (taskIds) =>
      Effect.gen(function* linesOf() {
        const db = yield* Database;
        const out = new Map<string, Json[]>();
        if (!taskIds.length) return out;
        const rank = sql<number>`row_number() over (partition by ${thread.task} order by ${thread.at} desc)`;
        const newest = db
          .select({ id: thread.id, rank: rank.as('rank') })
          .from(thread)
          .where(inArray(thread.task, taskIds))
          .as('newest');
        const rows = db
          .select({ line: thread })
          .from(thread)
          .innerJoin(newest, eq(newest.id, thread.id))
          .where(and(sql`${newest.rank} <= ${LINES_SHOWN}`))
          .orderBy(asc(thread.task), asc(thread.at))
          .all();
        for (const { line } of rows)
          out.set(line.task, [...(out.get(line.task) ?? []), { ...fromColumns(LINE_FIELDS, line), at: line.at }]);
        return out;
      }),
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
