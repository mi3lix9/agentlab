// A chat's turn as T3's database shows it: its runs going, its newest run and what it said, the chats it started.
// How the newest run ended (finished, a restart's cut, its owner's stop) is @agentlab/t3's reading of these facts.
import { and, desc, eq, gte, inArray, notInArray, sql } from 'drizzle-orm';
import { Effect } from 'effect';
import {
  dbError,
  epochMs,
  field,
  parentOf,
  query,
  SETTLED,
  stamp,
  typedInT3,
  type T3,
  type T3DbError,
} from './index.ts';
import { limitStops } from './stopped.ts';
import { Message, Run, Thread } from './schema.ts';

export interface TurnRead {
  ran: boolean; // the chat has a run at all
  run: string; // the newest run ('' : none)
  status: string; // its T3 status
  requested: number; // when it was asked for (epoch ms, 0: none)
  ended: number; // when it ended (epoch ms, 0: not yet)
  limit: boolean; // a usage limit stopped it (read from its words or error)
  continuation: boolean; // it is T3's own continuation of a run its restart cut
  byOwner: boolean; // it was asked by a message the owner typed in T3
  going: { thread: string; status: string }[]; // runs going in the chat and the chats it started
  activity: number; // the newest change, run or message in the chat or its children (epoch ms, 0: none)
  gone: '' | 'archived' | 'deleted'; // the chat is out of the owner's T3
}

// The chat's turn now.
export function readTurn(db: T3, thread: string): Effect.Effect<TurnRead, T3DbError> {
  return Effect.gen(function* readTurn() {
    const chat = yield* query(() =>
      db
        .select({
          deleted: Thread.deletedAt,
          archived: field(Thread.payload, 'archivedAt'),
          gone: field(Thread.payload, 'deletedAt'),
        })
        .from(Thread)
        .where(eq(Thread.threadId, thread))
        .get(),
    );
    const kids = (yield* query(() =>
      db
        .select({ id: Thread.threadId })
        .from(Thread)
        .where(eq(parentOf(Thread.payload), thread))
        .all(),
    )).map((t) => t.id);
    const threads = [thread, ...kids];
    const going = (yield* query(() =>
      db
        .select({ thread: Run.threadId, status: Run.status })
        .from(Run)
        .where(and(inArray(Run.threadId, threads), notInArray(Run.status, SETTLED)))
        .all(),
    )).map((r) => ({ thread: r.thread, status: r.status ?? '' }));
    const newest = yield* query(() =>
      db
        .select({
          run: Run.runId,
          status: Run.status,
          requested: Run.requestedAt,
          ended: Run.completedAt,
          continuation: field(Run.payload, 'restartContinuationOfRunId'),
          message: field(Run.payload, 'userMessageId'),
        })
        .from(Run)
        .where(eq(Run.threadId, thread))
        // the run that ended last (or started last while it goes): a queued message cancelled early never hides a cut
        .orderBy(desc(sql`coalesce(${Run.completedAt}, ${Run.requestedAt})`), desc(Run.requestedAt))
        .limit(1)
        .get(),
    );
    const message = newest?.message;
    const byOwner = message
      ? (yield* query(() =>
          db
            .select({ id: Message.messageId })
            .from(Message)
            .where(and(eq(Message.messageId, message), typedInT3()))
            .get(),
        )) !== undefined
      : false;
    const gone: TurnRead['gone'] = chat?.deleted || chat?.gone ? 'deleted' : chat?.archived ? 'archived' : '';
    const status = newest?.status ?? '';
    // a usage limit is read only off a settled newest run that finished or failed
    const settled = newest && !going.length && (status === 'completed' || status === 'failed');
    const ended = newest && { run: newest.run, thread, status: newest.status, done: newest.ended };
    const limit = settled && ended ? ((yield* limitStops(db, [ended])).get(newest.run)?.[0] ?? false) : false;
    return {
      ran: newest !== undefined,
      run: newest?.run ?? '',
      status,
      requested: epochMs(newest?.requested),
      ended: epochMs(newest?.ended),
      limit,
      continuation: Boolean(newest?.continuation),
      byOwner,
      going,
      activity: yield* activityOf(db, threads),
      gone,
    };
  });
}

const activityOf = (db: T3, threads: string[]): Effect.Effect<number, T3DbError> =>
  Effect.try({
    try: () => {
      const changed = db
        .select({ at: Thread.updatedAt })
        .from(Thread)
        .where(inArray(Thread.threadId, threads))
        .orderBy(desc(Thread.updatedAt))
        .limit(1)
        .get();
      const asked = db
        .select({ at: Run.requestedAt, ended: Run.completedAt })
        .from(Run)
        .where(inArray(Run.threadId, threads))
        .orderBy(desc(Run.requestedAt))
        .limit(1)
        .get();
      const said = db
        .select({ at: Message.createdAt })
        .from(Message)
        .where(inArray(Message.threadId, threads))
        .orderBy(desc(Message.createdAt))
        .limit(1)
        .get();
      return Math.max(epochMs(changed?.at), epochMs(asked?.at), epochMs(asked?.ended), epochMs(said?.at));
    },
    catch: dbError,
  });

// Which of these message ids T3 has: a message sent with an id of ours shows here once it landed.
export const landed = (db: T3, ids: readonly string[]): Effect.Effect<Set<string>, T3DbError> =>
  Effect.try({
    try: () => {
      if (!ids.length) return new Set<string>();
      const rows = db
        .select({ id: Message.messageId })
        .from(Message)
        .where(inArray(Message.messageId, [...ids]))
        .all();
      return new Set(rows.map((r) => r.id));
    },
    catch: dbError,
  });

// The chat a start carrying `key` in its first message made, if T3 has one: titled `title`, made since `since` (epoch
// ms). How a start that was cut off (a timeout, a restart) is found instead of started again.
export const startedWith = (db: T3, title: string, since: number, key: string): Effect.Effect<string, T3DbError> =>
  Effect.try({
    try: () => {
      const chats = db
        .select({ id: Thread.threadId })
        .from(Thread)
        .where(and(eq(Thread.title, title), gte(Thread.createdAt, stamp(since))))
        .all()
        .map((t) => t.id);
      if (!chats.length) return '';
      const first = db
        .select({ thread: Message.threadId, text: field(Message.payload, 'text') })
        .from(Message)
        .where(inArray(Message.threadId, chats))
        .orderBy(Message.createdAt)
        .all();
      return first.find((m) => (m.text ?? '').includes(key))?.thread ?? '';
    },
    catch: dbError,
  });
