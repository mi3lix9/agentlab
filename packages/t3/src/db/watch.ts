// What the hub's phone pings read of T3's database in one poll, with a query per kind (never one per chat), answered by
// the agent's Accounts app (contracts' `runtime.watch`).
import type { WatchAsk, Watched, WorkerRun } from '@agentlab/core/runtime';
import { and, asc, desc, eq, gt, gte, inArray, like, notInArray, sql } from 'drizzle-orm';
import { Effect } from 'effect';
import {
  dbError,
  epochMs,
  field,
  isOpen,
  isWorker,
  outsideChecks,
  query,
  textOf,
  type T3,
  type T3DbError,
} from './index.ts';
import { fromRun } from './limits.ts';
import { Message, Project, Request, Run, Thread, TurnItem } from './schema.ts';

export type Json = Record<string, unknown>;

// `checks`: the root of the "Watch checks" project; the chats in it are agentlab's own and never read here.
export function watch(db: T3, ask: WatchAsk, checks: string): Effect.Effect<Watched, T3DbError> {
  return Effect.gen(function* watch() {
    const none = { runs: [], requests: [], texts: {}, running: [], workers: [], items: {} };
    if (!ask.mark) {
      const runs = yield* query(() =>
        db
          .select({ m: sql<string>`coalesce(max(${Run.completedAt}), '')` })
          .from(Run)
          .get(),
      );
      const requests = yield* query(() =>
        db
          .select({ m: sql<string>`coalesce(max(${Request.createdAt}), '')` })
          .from(Request)
          .get(),
      );
      return { ...none, start: { runs: runs?.m ?? '', requests: requests?.m ?? '' } };
    }
    const { mark } = ask;
    const runs = (yield* query(() =>
      db
        .select({
          rid: Run.runId,
          tid: Run.threadId,
          status: Run.status,
          started: Run.requestedAt,
          done: Run.completedAt,
          title: Thread.title,
          worker: sql<number>`${isWorker()}`,
          projId: Thread.projectId,
          proj: Project.title,
        })
        .from(Run)
        .innerJoin(Thread, eq(Thread.threadId, Run.threadId))
        .leftJoin(Project, eq(Project.projectId, Thread.projectId))
        .where(and(gt(Run.completedAt, mark.runs), outsideChecks(checks)))
        .orderBy(asc(Run.completedAt))
        .all(),
    )).map((r) => ({ ...r, worker: Boolean(r.worker) }));
    const requests = yield* query(() =>
      db
        .select({
          rqid: Request.runtimeRequestId,
          tid: Request.threadId,
          kind: Request.kind,
          created: Request.createdAt,
          status: Request.status,
          title: Thread.title,
          proj: Project.title,
        })
        .from(Request)
        .innerJoin(Thread, eq(Thread.threadId, Request.threadId))
        .leftJoin(Project, eq(Project.projectId, Thread.projectId))
        .where(and(gt(Request.createdAt, mark.requests), outsideChecks(checks)))
        .orderBy(asc(Request.createdAt))
        .all(),
    );
    const judged = runs.filter((r) => !r.worker && r.status !== 'cancelled');
    const spans = [
      ...ask.jobs.map((j): [string | null, string | null] => [j.projId, j.start]),
      ...judged.map((r): [string | null, string | null] => [r.projId, r.started]),
    ].filter((s): s is [string, string] => s[0] !== null && s[1] !== null);
    const oldest = spans.map(([, start]) => start).sort()[0];
    const failed = runs.filter((r) => !r.worker && r.status === 'failed');
    const texts = yield* lastTexts(db, new Set([...ask.jobs.map((j) => j.rid), ...judged.map((r) => r.rid)]));
    const errors = yield* runErrors(db, new Set(failed.map((r) => r.tid)), new Set(failed.map((r) => r.rid)));
    // a usage limit's stop, from T3's error item and the run's last words (T3's rule)
    const limited = (r: (typeof runs)[number]): boolean => {
      if (r.worker || r.status !== 'failed') return false;
      const error = errors.get(r.rid);
      return fromRun(error ? JSON.stringify(error) : '', [texts.get(r.rid) ?? ''], epochMs(r.done))[0];
    };
    return {
      start: null,
      runs: runs.map((r) => ({ ...r, limited: limited(r) })),
      requests,
      texts: Object.fromEntries(texts),
      running: [...(yield* runningChats(db, new Set([...ask.jobs.map((j) => j.tid), ...judged.map((r) => r.tid)])))],
      workers: oldest === undefined ? [] : yield* workerRuns(db, new Set(spans.map(([p]) => p)), oldest),
      items: Object.fromEntries(
        yield* requestItems(db, new Set(requests.filter((r) => r.status === 'pending').map((r) => r.tid))),
      ),
    };
  });
}

// {run: its last assistant message}, for all of them in one query.
export const lastTexts = (db: T3, runIds: ReadonlySet<string>): Effect.Effect<Map<string, string>, T3DbError> =>
  Effect.try({
    try: () => {
      const out = new Map<string, string>();
      if (!runIds.size) return out;
      const rows = db
        .select({ run: Message.runId, text: textOf(Message.payload) })
        .from(Message)
        .where(and(inArray(Message.runId, [...runIds]), eq(Message.role, 'assistant')))
        .orderBy(asc(Message.createdAt))
        .all();
      for (const r of rows) if (r.run) out.set(r.run, r.text ?? '');
      return out;
    },
    catch: dbError,
  });

// {run: its error turn item}, for all of them in one query (the last one of a run wins).
export const runErrors = (
  db: T3,
  threads: ReadonlySet<string>,
  runIds: ReadonlySet<string>,
): Effect.Effect<Map<string, Json>, T3DbError> =>
  Effect.try({
    try: () => {
      const out = new Map<string, Json>();
      if (!runIds.size) return out;
      const runOf = field(TurnItem.payload, 'runId');
      const rows = db
        .select({ run: runOf, payload: TurnItem.payload })
        .from(TurnItem)
        .where(and(inArray(TurnItem.threadId, [...threads]), eq(TurnItem.type, 'error'), inArray(runOf, [...runIds])))
        .orderBy(asc(TurnItem.ordinal))
        .all();
      for (const r of rows) if (r.run) out.set(r.run, r.payload);
      return out;
    },
    catch: dbError,
  });

// {chat: its 20 newest request turn items, newest first}, for all of them in one query.
export const requestItems = (db: T3, threadIds: ReadonlySet<string>): Effect.Effect<Map<string, Json[]>, T3DbError> =>
  Effect.try({
    try: () => {
      const out = new Map<string, Json[]>();
      if (!threadIds.size) return out;
      const rows = db
        .select({ thread: TurnItem.threadId, payload: TurnItem.payload })
        .from(TurnItem)
        .where(and(inArray(TurnItem.threadId, [...threadIds]), like(TurnItem.type, '%request%')))
        .orderBy(desc(TurnItem.ordinal))
        .all();
      for (const r of rows) {
        const mine = out.get(r.thread) ?? [];
        const item = r.payload as unknown;
        if (mine.length < 20 && item && typeof item === 'object' && !Array.isArray(item)) mine.push(item as Json);
        out.set(r.thread, mine);
      }
      return out;
    },
    catch: dbError,
  });

// The chats among these with a run that has no end time yet.
export const runningChats = (db: T3, threadIds: ReadonlySet<string>): Effect.Effect<Set<string>, T3DbError> =>
  Effect.try({
    try: () => {
      if (!threadIds.size) return new Set<string>();
      const rows = db
        .select({ thread: Run.threadId })
        .from(Run)
        .where(and(inArray(Run.threadId, [...threadIds]), isOpen()))
        .all();
      return new Set(rows.map((r) => r.thread));
    },
    catch: dbError,
  });

// Runs of worker chats in these projects, requested at `since` or later.
export const workerRuns = (
  db: T3,
  projectIds: ReadonlySet<string>,
  since: string,
): Effect.Effect<WorkerRun[], T3DbError> =>
  Effect.try({
    try: () => {
      if (!projectIds.size) return [];
      const going = sql<number>`${and(isOpen(), notInArray(Run.status, ['cancelled']))}`;
      const rows = db
        .select({ project: Thread.projectId, at: Run.requestedAt, going })
        .from(Run)
        .innerJoin(Thread, eq(Thread.threadId, Run.threadId))
        .where(and(isWorker(), inArray(Thread.projectId, [...projectIds]), gte(Run.requestedAt, since)))
        .all();
      return rows
        .filter((r): r is { project: string; at: string; going: number } => r.project !== null && r.at !== null)
        .map((r) => ({ projectId: r.project, requestedAt: r.at, going: Boolean(r.going) }));
    },
    catch: dbError,
  });
