// How busy the agent is, from T3's database: chats running (the owner's, and background ones such as a companion's),
// waiting on an answer, finished or failed in the last hours, and paused by a usage limit (a limit stop is no failure:
// the resumer continues it). Subagents don't count as chats of their own. Answered by the agent's Accounts app
// (contracts' `runtime.activity`).
import type { Activity, FailedChat, PausedChat, RunningChat, SinceFailing } from '@agentlab/core/runtime';
import { HOUR_MS } from '@agentlab/platform/utils/time';
import { and, countDistinct, desc, eq, gt, inArray, isNull, not, sql } from 'drizzle-orm';
import { Effect } from 'effect';
import {
  dbError,
  epochMs,
  hasStatus,
  isActive,
  isSubagent,
  isWorker,
  newestOwnerChat,
  query,
  Request,
  Run,
  stamp,
  Thread,
  waitsOnOwner,
  type T3,
  type T3DbError,
} from './index.ts';
import { limited, limitStops, settled } from './stopped.ts';
import { lastTexts, runErrors, type Json } from './watch.ts';

export const RECENT_MS = 6 * HOUR_MS;

export type Chats = Omit<Activity, 'environment'>;

// A T3 that never ran: no chats.
export const NO_CHATS: Chats = {
  newest: '',
  chats: [],
  running: 0,
  background: 0,
  waiting: 0,
  done: 0,
  failed: 0,
  recovered: 0,
  paused: [],
  failedChats: [],
};

// `checks`: the root of the "Watch checks" project; its chats' requests are agentlab's to answer, not waiting on the owner.
export function activity(db: T3, checks: string, at = Date.now()): Effect.Effect<Chats, T3DbError> {
  return Effect.gen(function* activity() {
    const cutoff = stamp(at - RECENT_MS);
    const worker = sql<number>`${isWorker()}`;
    let running = 0;
    let background = 0;
    const active = yield* query(() =>
      db
        .select({ worker, n: countDistinct(Thread.threadId) })
        .from(Run)
        .innerJoin(Thread, eq(Thread.threadId, Run.threadId))
        .where(and(isActive(), isNull(Thread.deletedAt), not(isSubagent())))
        .groupBy(worker)
        .all(),
    );
    for (const { worker: isBackground, n } of active) {
      if (isBackground) background += n;
      else running += n;
    }
    const waiting = yield* query(() =>
      db
        .select({ n: countDistinct(Request.threadId) })
        .from(Request)
        .innerJoin(Thread, eq(Thread.threadId, Request.threadId))
        .where(waitsOnOwner(checks))
        .get(),
    );
    const recent = and(gt(Run.completedAt, cutoff), isNull(Thread.deletedAt), not(isSubagent()));
    const done = yield* query(() =>
      db
        .select({ n: countDistinct(Thread.threadId) })
        .from(Run)
        .innerJoin(Thread, eq(Thread.threadId, Run.threadId))
        .where(and(recent, eq(Run.status, 'completed')))
        .get(),
    );
    const failed = yield* failedRuns(db, cutoff);
    const since = yield* sinceFailing(db, failed);
    return {
      newest: yield* newestOwnerChat(db, checks),
      chats: yield* activeChats(db, checks),
      running,
      background,
      waiting: waiting?.n ?? 0,
      done: done?.n ?? 0,
      failed: failed.length,
      recovered: [...since.values()].filter((s) => s === 'recovered').length,
      paused: yield* pausedChats(db, at),
      failedChats: yield* failedChats(db, failed, since),
    };
  });
}

// The chats working or waiting on an answer, newest first; a subagent is part of its lead's.
const activeChats = (db: T3, checks: string): Effect.Effect<RunningChat[], T3DbError> =>
  Effect.try({
    try: () => {
      const worker = sql<number>`${isWorker()}`;
      const running = db
        .select({ thread: Thread.threadId, title: Thread.title, since: sql<string>`max(${Run.requestedAt})`, worker })
        .from(Run)
        .innerJoin(Thread, eq(Thread.threadId, Run.threadId))
        .where(and(isActive(), isNull(Thread.deletedAt), not(isSubagent())))
        .groupBy(Thread.threadId)
        .all();
      const asking = db
        .select({
          thread: Thread.threadId,
          title: Thread.title,
          since: sql<string>`min(${Request.createdAt})`,
          worker,
        })
        .from(Request)
        .innerJoin(Thread, eq(Thread.threadId, Request.threadId))
        .where(waitsOnOwner(checks))
        .groupBy(Thread.threadId)
        .all();
      const waiting = new Set(asking.map((c) => c.thread));
      const chats = new Map<string, RunningChat>();
      for (const c of [...asking, ...running])
        chats.set(c.thread, {
          thread: c.thread,
          title: c.title ?? '',
          since: epochMs(c.since),
          waiting: waiting.has(c.thread),
          background: Boolean(c.worker),
        });
      return [...chats.values()].toSorted((a, b) => b.since - a.since);
    },
    catch: dbError,
  });

// The chats a usage limit paused, newest stop first: a subagent's folds into its lead's, and a settled chat (marked
// settled in T3, written in since) is continued by nobody, so both are left out.
export function pausedChats(db: T3, at = Date.now()): Effect.Effect<PausedChat[], T3DbError> {
  return Effect.gen(function* pausedChats() {
    const stopped = yield* limited(db, at);
    if (!stopped.length) return [];
    const done = yield* settled(
      db,
      stopped.map((p) => p.run),
    );
    const paused = stopped.filter((p) => !done[p.run]);
    if (!paused.length) return [];
    const kinds = yield* query(() =>
      db
        .select({
          thread: Thread.threadId,
          subagent: sql<number>`${isSubagent()}`,
          worker: sql<number>`${isWorker()}`,
        })
        .from(Thread)
        .where(
          inArray(
            Thread.threadId,
            paused.map((p) => p.thread),
          ),
        )
        .all(),
    );
    const kind = new Map(kinds.map((k) => [k.thread, k]));
    return paused
      .filter((p) => !kind.get(p.thread)?.subagent)
      .map((p) => ({ ...p, background: Boolean(kind.get(p.thread)?.worker) }))
      .toSorted((a, b) => b.stopped - a.stopped);
  });
}

interface FailedRun {
  run: string;
  thread: string;
  status: string | null;
  done: string | null;
  title: string | null;
  worker: number;
}

// Each chat's newest run that failed since `cutoff`, newest first; a usage-limit stop is no failure.
function failedRuns(db: T3, cutoff: string): Effect.Effect<FailedRun[], T3DbError> {
  return Effect.gen(function* failedRuns() {
    const rows = yield* query(() =>
      db
        .select({
          run: Run.runId,
          thread: Run.threadId,
          status: Run.status,
          done: Run.completedAt,
          title: Thread.title,
          worker: sql<number>`${isWorker()}`,
        })
        .from(Run)
        .innerJoin(Thread, eq(Thread.threadId, Run.threadId))
        // failed runs are found on a status index, so the runs are not all read
        .where(and(gt(Run.completedAt, cutoff), isNull(Thread.deletedAt), not(isSubagent()), hasStatus('failed')))
        .orderBy(desc(Run.completedAt))
        .all(),
    );
    const stops = yield* limitStops(db, rows);
    const seen = new Set<string>();
    return rows.filter((r) => {
      if (stops.get(r.run)?.[0] || seen.has(r.thread)) return false;
      seen.add(r.thread);
      return true;
    });
  });
}

// What each failed chat did after its failure: working again now, finished a run since, or nothing yet.
const sinceFailing = (db: T3, failed: readonly FailedRun[]): Effect.Effect<Map<string, SinceFailing>, T3DbError> =>
  Effect.try({
    try: () => {
      const out = new Map<string, SinceFailing>(failed.map((r) => [r.thread, 'failed']));
      if (!failed.length) return out;
      const threads = [...out.keys()];
      const later = db
        .select({
          thread: Run.threadId,
          status: Run.status,
          done: Run.completedAt,
          active: sql<number>`${isActive()}`,
        })
        .from(Run)
        .where(inArray(Run.threadId, threads))
        .all();
      const failedAt = new Map(failed.map((r) => [r.thread, r.done ?? '']));
      for (const r of later) {
        if (r.active) out.set(r.thread, 'working');
        else if (
          r.status === 'completed' &&
          (r.done ?? '') > (failedAt.get(r.thread) ?? '') &&
          out.get(r.thread) !== 'working'
        )
          out.set(r.thread, 'recovered');
      }
      return out;
    },
    catch: dbError,
  });

// The chats behind the failed count, newest failure first.
function failedChats(
  db: T3,
  failed: readonly FailedRun[],
  since: Map<string, SinceFailing>,
): Effect.Effect<FailedChat[], T3DbError> {
  return Effect.gen(function* failedChats() {
    if (!failed.length) return [];
    const runs = new Set(failed.map((r) => r.run));
    const errors = yield* runErrors(db, new Set(failed.map((r) => r.thread)), runs);
    const said = yield* lastTexts(db, runs);
    return failed.map((r) => ({
      thread: r.thread,
      title: r.title ?? '',
      at: epochMs(r.done),
      error: errorText(errors.get(r.run)),
      said: said.get(r.run) ?? '',
      background: Boolean(r.worker),
      since: since.get(r.thread) ?? 'failed',
    }));
  });
}

// The words of a T3 `error` turn item: its failure's message, else its own message or title.
function errorText(item: Json | undefined): string {
  if (!item) return '';
  const failure = item['failure'];
  const f = typeof failure === 'object' && failure !== null ? (failure as Json) : {};
  const words = [f['message'], item['message'], item['title']].find((w) => typeof w === 'string' && w.trim());
  return typeof words === 'string' ? words : '';
}
