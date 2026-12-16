// What T3's database says about the agent's chats for its keepers: whether a run is going (the updater, the host's
// deploys), the runs without a finished status (a restart's list of cut-off turns), and each worktree's chats (the
// janitors: an agent's idle worktrees, the host agent's T3 worktrees, a finished review's).
import type { WorktreeUse } from '@agentlab/core/runtime';
import { inArray, notInArray, sql } from 'drizzle-orm';
import { Effect } from 'effect';
import { DAY_MS } from '@agentlab/platform/utils/time';
import { dbError, epochMs, inProgress, isOpen, parentOf, query, SETTLED, type T3, type T3DbError } from './index.ts';
import { Run, Thread } from './schema.ts';
import { limited } from './stopped.ts';

export const PAUSED_MS = 7 * DAY_MS; // a chat a usage limit stopped this recently goes on after the reset

// Any run in progress: no end time and no finished status.
export const busy = (db: T3): Effect.Effect<boolean, T3DbError> =>
  Effect.try({
    try: () => db.select({ id: Run.runId }).from(Run).where(inProgress()).limit(1).get() !== undefined,
    catch: dbError,
  });

// [run id, thread id] of every run without a finished status, ended or not.
export const inflight = (db: T3): Effect.Effect<[string, string][], T3DbError> =>
  Effect.try({
    try: () =>
      db
        .select({ run: Run.runId, thread: Run.threadId })
        .from(Run)
        .where(notInArray(Run.status, SETTLED))
        .all()
        .map((r): [string, string] => [r.run, r.thread]),
    catch: dbError,
  });

// The chats a usage limit stopped within PAUSED_MS: live too, as they go on after the reset.
const pausedChats = (db: T3, now: number): Effect.Effect<Set<string>, T3DbError> =>
  Effect.map(limited(db, now, PAUSED_MS), (stopped) => new Set(stopped.map((x) => x.thread)));

// Per worktree path (as T3 recorded it) its chats' use. `done` goes from finished (the latest end wins) to live and
// stays live: one live chat keeps the worktree. Chats T3 never settles (delegate_task children) count from their last
// finished turn.
export function worktrees(db: T3, now: number = Date.now()): Effect.Effect<Map<string, WorktreeUse>, T3DbError> {
  return Effect.gen(function* worktrees() {
    const runs = new Map(
      (yield* query(() =>
        db
          .select({
            thread: Run.threadId,
            ended: sql<string | null>`max(${Run.completedAt})`,
            last: sql<string | null>`max(max(coalesce(${Run.requestedAt}, '')), max(coalesce(${Run.completedAt}, '')))`,
            unfinished: sql<number>`count(*) filter (where ${isOpen()})`,
          })
          .from(Run)
          .groupBy(Run.threadId)
          .all(),
      )).map((r) => [r.thread, r]),
    );
    const paused = yield* pausedChats(db, now);
    const out = new Map<string, WorktreeUse>();
    const threads = yield* query(() =>
      db
        .select({
          thread: Thread.threadId,
          created: Thread.createdAt,
          deleted: Thread.deletedAt,
          payload: Thread.payload,
        })
        .from(Thread)
        .all(),
    );
    for (const { thread, created, deleted, payload } of threads) {
      const wt = payload['worktreePath'];
      if (typeof wt !== 'string' || !wt) continue;
      const use = out.get(wt) ?? { done: 0, running: false, open: 0, last: 0 };
      const run = runs.get(thread);
      const live = (run?.unfinished ?? 0) > 0 || paused.has(thread);
      const settled = epochMs(payload['settledAt']);
      const unsettled = epochMs(payload['unsettledAt']);
      const ended =
        epochMs(deleted ?? payload['deletedAt']) ||
        epochMs(payload['archivedAt']) ||
        (settled > unsettled ? settled : 0) ||
        (!settled && !unsettled ? epochMs(run?.ended ?? payload['updatedAt']) : 0);
      if (live || !ended) use.done = null;
      else if (use.done !== null) use.done = Math.max(use.done, ended);
      if (live) use.running = true;
      if (!(deleted ?? payload['deletedAt']) && !payload['archivedAt']) {
        use.open += 1;
        use.last = Math.max(use.last, epochMs(run?.last || created));
      }
      out.set(wt, use);
    }
    return out;
  });
}

// worktrees(), only for the worktrees a chat and its workers (at any depth) use.
export function chatWorktrees(
  db: T3,
  thread: string,
  now: number = Date.now(),
): Effect.Effect<Map<string, WorktreeUse>, T3DbError> {
  return Effect.gen(function* chatWorktrees() {
    const chats = new Set([thread]);
    let fresh = [thread];
    while (fresh.length) {
      const found = yield* query(() =>
        db
          .select({ thread: Thread.threadId })
          .from(Thread)
          .where(inArray(parentOf(Thread.payload), fresh))
          .all(),
      );
      fresh = found.map((r) => r.thread).filter((t) => !chats.has(t));
      for (const t of fresh) chats.add(t);
    }
    const paths = new Set(
      (yield* query(() =>
        db
          .select({ payload: Thread.payload })
          .from(Thread)
          .where(inArray(Thread.threadId, [...chats]))
          .all(),
      )).map((r) => r.payload['worktreePath']),
    );
    const all = yield* worktrees(db, now);
    return new Map([...all].filter(([wt]) => paths.has(wt)));
  });
}
