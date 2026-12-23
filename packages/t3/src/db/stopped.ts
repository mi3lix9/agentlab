// The chats a usage limit stopped, read from T3's database: the resumer's list of chats to say "continue" to, and the
// hub's way to tell a limit stop from a real failure.
import { and, eq, gte, inArray, isNotNull, isNull, ne, notInArray, sql } from 'drizzle-orm';
import { Effect } from 'effect';
import { HOUR_MS } from '@agentlab/platform/utils/time';
import { epochMs, field, inProgress, parentOf, query, stamp, typedInT3, type T3, type T3DbError } from './index.ts';
import { fromRun, type Hit } from './limits.ts';
import { Message, Run, Thread, TurnItem } from './schema.ts';

// A chat a usage limit stopped, with nothing run in it since.
export interface Limited {
  thread: string;
  title: string;
  run: string; // the stopped run: one "continue" per stopped run
  stopped: number; // epoch ms
  resets_at: number | null; // null when nothing says
}

export interface EndedRun {
  run: string;
  thread: string;
  status: string | null;
  done: string | null; // T3's completedAt
}

export const RECENT_MS = 24 * HOUR_MS; // an older stop is left alone: someone has seen it by now

// {run: [hit, reset]} for these ended runs: whether a usage limit stopped each, read from its error items and words.
export function limitStops(db: T3, runs: readonly EndedRun[]): Effect.Effect<Map<string, Hit>, T3DbError> {
  return Effect.gen(function* limitStops() {
    const out = new Map<string, Hit>();
    if (!runs.length) return out;
    const errors = new Map<string, string>();
    const said = new Map<string, string[]>(runs.map((r) => [r.run, []]));
    const runOf = field(TurnItem.payload, 'runId');
    const items = yield* query(() =>
      db
        .select({ run: runOf, type: TurnItem.type, payload: TurnItem.payload })
        .from(TurnItem)
        .where(
          and(
            inArray(TurnItem.threadId, [...new Set(runs.map((r) => r.thread))]),
            inArray(TurnItem.type, ['error', 'assistant_message']),
            inArray(
              runOf,
              runs.map((r) => r.run),
            ),
          ),
        )
        .orderBy(TurnItem.ordinal)
        .all(),
    );
    for (const item of items) {
      if (item.run === null) continue;
      if (item.type === 'error') errors.set(item.run, JSON.stringify(item.payload));
      else {
        const text = item.payload['text'];
        said.get(item.run)?.push(typeof text === 'string' ? text : '');
      }
    }
    for (const r of runs) {
      const error = r.status === 'failed' ? (errors.get(r.run) ?? '') : '';
      out.set(r.run, fromRun(error, said.get(r.run) ?? [], epochMs(r.done)));
    }
    return out;
  });
}

// Chats whose latest finished run a usage limit stopped within `recent`, with no run going since (a queued run that
// never started, which T3 keeps behind a paused turn, does not count), not archived or deleted. Two queries: the
// runs, then their error items and words.
export function limited(db: T3, now: number, recent: number = RECENT_MS): Effect.Effect<Limited[], T3DbError> {
  return Effect.gen(function* limited() {
    const since = stamp(now - recent);
    const rows = yield* query(() => {
      const ranked = db
        .select({
          run: Run.runId,
          thread: Run.threadId,
          status: Run.status,
          done: Run.completedAt,
          rn: sql<number>`row_number() over (partition by ${Run.threadId} order by ${Run.completedAt} desc)`.as('rn'),
        })
        .from(Run)
        // only chats with a run that ended since: the rest are never ranked, so their rows are never read
        .where(
          and(
            isNotNull(Run.completedAt),
            inArray(Run.threadId, db.select({ thread: Run.threadId }).from(Run).where(gte(Run.completedAt, since))),
          ),
        )
        .as('ranked');
      const going = db
        .select({ thread: Run.threadId })
        .from(Run)
        .where(and(inProgress(), ne(Run.status, 'queued')));
      return db
        .select({
          run: ranked.run,
          thread: ranked.thread,
          status: ranked.status,
          done: ranked.done,
          title: Thread.title,
        })
        .from(ranked)
        .innerJoin(Thread, eq(Thread.threadId, ranked.thread))
        .where(
          and(
            eq(ranked.rn, 1),
            inArray(ranked.status, ['failed', 'completed']),
            gte(ranked.done, since),
            notInArray(ranked.thread, going),
            isNull(Thread.deletedAt),
            isNull(field(Thread.payload, 'archivedAt')),
          ),
        )
        .all();
    });
    const stops = yield* limitStops(db, rows);
    const out: Limited[] = [];
    for (const r of rows) {
      const [hit, resets] = stops.get(r.run) ?? [false, null];
      if (hit)
        out.push({ thread: r.thread, title: r.title ?? '', run: r.run, stopped: epochMs(r.done), resets_at: resets });
    }
    return out;
  });
}

// Why a chat a limit stopped needs no "continue" any more. T3 settles a child chat (a subagent's, a delegated task's)
// itself when its run ends, limit or not, so only a top-level chat's settle counts: the owner's, or a companion's
// review that settled itself once done.
export const SETTLED_BY = {
  deleted: 'deleted',
  archived: 'archived',
  marked: 'marked settled in T3',
  wrote: 'you wrote in it since',
  finished: 'a later run finished',
  started: 'started again since',
} as const;

// Why a chat is closed in T3 ('' while it is open): gone, archived, or marked settled (a child chat's settle is T3's own).
// `thread` is null when T3 has no such chat.
export function closedBy(
  thread: { deleted: string | null; payload: Record<string, unknown> | null; parent: string | null } | null,
): string {
  const p = thread?.payload;
  if (!thread || !p || thread.deleted || p['deletedAt']) return SETTLED_BY.deleted;
  if (p['archivedAt']) return SETTLED_BY.archived;
  return p['settledOverride'] === 'settled' && !thread.parent ? SETTLED_BY.marked : '';
}

// {run: why its chat is settled} for those of these stopped runs whose chat is; a run T3 no longer has counts as
// deleted. Three queries: the runs and their chats, the later runs, the owner's messages.
export function settled(db: T3, runs: readonly string[]): Effect.Effect<Record<string, string>, T3DbError> {
  return Effect.gen(function* settled() {
    const out: Record<string, string> = {};
    if (!runs.length) return out;
    const rows = yield* query(() =>
      db
        .select({
          run: Run.runId,
          thread: Run.threadId,
          done: Run.completedAt,
          deleted: Thread.deletedAt,
          payload: Thread.payload,
          parent: parentOf(Thread.payload),
        })
        .from(Run)
        .leftJoin(Thread, eq(Thread.threadId, Run.threadId))
        .where(inArray(Run.runId, [...runs]))
        .all(),
    );
    const found = new Map(rows.map((r) => [r.run, r]));
    const open: { run: string; thread: string; stopped: number }[] = [];
    for (const run of runs) {
      const r = found.get(run);
      const closed = closedBy(r ?? null);
      if (closed) out[run] = closed;
      else if (r) open.push({ run, thread: r.thread, stopped: epochMs(r.done) });
    }
    if (!open.length) return out;
    const threads = [...new Set(open.map((o) => o.thread))];
    const later = yield* query(() =>
      db
        .select({
          run: Run.runId,
          thread: Run.threadId,
          status: Run.status,
          asked: Run.requestedAt,
          done: Run.completedAt,
        })
        .from(Run)
        .where(and(inArray(Run.threadId, threads), ne(Run.status, 'queued'))) // a queued run waits behind the paused turn
        .all(),
    );
    const wrote = yield* query(() =>
      db
        .select({ thread: Message.threadId, at: Message.createdAt })
        .from(Message)
        .where(and(inArray(Message.threadId, threads), typedInT3()))
        .all(),
    );
    for (const o of open) {
      const since = (at: string | null) => epochMs(at) > o.stopped;
      const next = later.filter((l) => l.thread === o.thread && l.run !== o.run && (since(l.asked) || since(l.done)));
      if (wrote.some((m) => m.thread === o.thread && since(m.at))) out[o.run] = SETTLED_BY.wrote;
      else if (next.some((l) => l.status === 'completed')) out[o.run] = SETTLED_BY.finished;
      else if (next.length) out[o.run] = SETTLED_BY.started;
    }
    return out;
  });
}
