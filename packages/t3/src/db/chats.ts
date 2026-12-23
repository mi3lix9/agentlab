// One chat as T3's database shows it, for the services that drive chats (through @agentlab/t3): its runs and its
// workers', its activity, the approvals it waits on, what a check run handed back, its model and mode.
import { and, asc, desc, eq, inArray, isNull, like, max, notInArray, sql } from 'drizzle-orm';
import { Effect } from 'effect';
import {
  dbError,
  epochMs,
  field,
  parentOf,
  query,
  SETTLED,
  startedBy,
  textOf,
  type T3,
  type T3DbError,
} from './index.ts';
import { asString as str, isRecord } from '@agentlab/platform/utils/json';
import { limitStops } from './stopped.ts';
import { Message, Project, Request, Run, Thread, TurnItem } from './schema.ts';

// The chats a chat started (its workers, its subagents).
export const childrenOf = (db: T3, thread: string): Effect.Effect<string[], T3DbError> =>
  Effect.try({
    try: () =>
      db
        .select({ id: Thread.threadId })
        .from(Thread)
        .where(startedBy(Thread.payload, [thread]))
        .all()
        .map((t) => t.id),
    catch: dbError,
  });

const FIRST_MESSAGES = 5; // a chat's brief is its first message; a few more in case T3 puts a note before it
const MAX_LINEAGE = 8; // a lead, its children and theirs

// Whether `mark` is in one of the first messages of the chat or of the chat that started it, and so on up.
export const markedLineage = (db: T3, thread: string, mark: string): Effect.Effect<boolean, T3DbError> =>
  Effect.try({
    try: () => {
      let id: string | null = thread;
      for (let depth = 0; id && depth < MAX_LINEAGE; depth++) {
        const first = db
          .select({ text: textOf(Message.payload) })
          .from(Message)
          .where(eq(Message.threadId, id))
          .orderBy(asc(Message.createdAt))
          .limit(FIRST_MESSAGES)
          .all();
        if (first.some((m) => (m.text ?? '').includes(mark))) return true;
        id =
          db
            .select({ parent: parentOf(Thread.payload) })
            .from(Thread)
            .where(eq(Thread.threadId, id))
            .get()?.parent ?? null;
      }
      return false;
    },
    catch: dbError,
  });

export interface RunsRead {
  going: { thread: string; status: string }[]; // its runs, and those of chats it started, with no finished status
  last: string; // the status of its own run that ended last, or that started last while it goes ('' : none)
  ended: number; // when that run ended (epoch ms, 0: none or not yet)
  error?: string; // why that run failed, from its error item (set only when it failed and T3 said)
  limit?: number | null; // a usage limit stopped that run: when it resets (epoch ms, null: nothing says); unset otherwise
}

// The words of a T3 `error` turn item (JSON): its failure message, else its title or message.
function errorWords(payload: unknown): string {
  if (!isRecord(payload)) return '';
  const failure = isRecord(payload['failure']) ? payload['failure'] : undefined;
  const words = [failure?.['message'], payload['title'], payload['message']].find(
    (w): w is string => typeof w === 'string' && w !== '',
  );
  return (words ?? '').slice(0, 300);
}

// The chat's runs and those of the chats it started (which T3's stop stops with it).
export function runsOf(db: T3, thread: string): Effect.Effect<RunsRead, T3DbError> {
  return Effect.gen(function* runsOf() {
    const threads = [thread, ...(yield* childrenOf(db, thread))];
    const going = (yield* query(() =>
      db
        .select({ thread: Run.threadId, status: Run.status })
        .from(Run)
        .where(and(inArray(Run.threadId, threads), notInArray(Run.status, SETTLED)))
        .all(),
    )).map((r) => ({ thread: r.thread, status: r.status ?? '' }));
    const last = yield* query(() =>
      db
        .select({ run: Run.runId, status: Run.status, ended: Run.completedAt })
        .from(Run)
        .where(eq(Run.threadId, thread))
        .orderBy(desc(sql`coalesce(${Run.completedAt}, ${Run.requestedAt})`), desc(Run.requestedAt))
        .limit(1)
        .get(),
    );
    const failed = last?.status === 'failed' ? last.run : undefined;
    const item = failed
      ? yield* query(() =>
          db
            .select({ payload: TurnItem.payload })
            .from(TurnItem)
            .where(
              and(
                eq(TurnItem.threadId, thread),
                eq(TurnItem.type, 'error'),
                eq(field(TurnItem.payload, 'runId'), failed),
              ),
            )
            .orderBy(desc(TurnItem.ordinal))
            .limit(1)
            .get(),
        )
      : undefined;
    const error = errorWords(item?.payload);
    // a usage limit is read only off a settled newest run that finished or failed
    const settled = last && !going.length && (last.status === 'completed' || last.status === 'failed');
    const [limited, resetsAt] = settled
      ? ((yield* limitStops(db, [{ run: last.run, thread, status: last.status, done: last.ended }])).get(last.run) ?? [
          false,
          null,
        ])
      : [false, null];
    return {
      going,
      last: last?.status ?? '',
      ended: epochMs(last?.ended),
      ...(error && { error }),
      ...(limited && { limit: resetsAt }),
    };
  });
}

// Whether the chat has a run without a finished status.
export const hasRunGoing = (db: T3, thread: string): Effect.Effect<boolean, T3DbError> =>
  Effect.try({
    try: () =>
      db
        .select({ id: Run.runId })
        .from(Run)
        .where(and(eq(Run.threadId, thread), notInArray(Run.status, SETTLED)))
        .limit(1)
        .all().length > 0,
    catch: dbError,
  });

// When the chat, or a chat it started, last showed activity (a change, a run asked or ended, a message), in epoch
// ms; 0 when T3 shows none.
export function lastActivity(db: T3, thread: string): Effect.Effect<number, T3DbError> {
  return Effect.gen(function* lastActivity() {
    const threads = [thread, ...(yield* childrenOf(db, thread))];
    const changed = yield* query(() =>
      db
        .select({ at: max(Thread.updatedAt) })
        .from(Thread)
        .where(inArray(Thread.threadId, threads))
        .get(),
    );
    const ran = yield* query(() =>
      db
        .select({ asked: max(Run.requestedAt), ended: max(Run.completedAt) })
        .from(Run)
        .where(inArray(Run.threadId, threads))
        .get(),
    );
    const said = yield* query(() =>
      db
        .select({ at: max(Message.createdAt) })
        .from(Message)
        .where(inArray(Message.threadId, threads))
        .get(),
    );
    return Math.max(epochMs(changed?.at), epochMs(ran?.asked), epochMs(ran?.ended), epochMs(said?.at));
  });
}

export interface Pending {
  requestId: string;
  kind: string; // command | file-read | file-change | mcp-elicitation | permission
  tool: string; // the tool it is for ("mcp__sentry__search_issues", "Bash"), '' when T3 doesn't show it
}

// The approvals the chat waits on, each with the tool it is for (Claude's request id carries its tool call's id).
export const pendingOf = (db: T3, thread: string): Effect.Effect<Pending[], T3DbError> =>
  Effect.try({
    try: () => {
      const asks = db
        .select({ id: Request.runtimeRequestId, kind: Request.kind })
        .from(Request)
        .where(and(eq(Request.threadId, thread), eq(Request.status, 'pending')))
        .all();
      return asks.map((a) => {
        const call = /native-request:([\w-]+?):/.exec(a.id)?.[1] ?? '';
        const item = call
          ? db
              .select({ payload: TurnItem.payload })
              .from(TurnItem)
              .where(and(eq(TurnItem.threadId, thread), like(TurnItem.turnItemId, `%:native-item:${call}`)))
              .get()
          : undefined;
        return { requestId: a.id, kind: a.kind ?? '', tool: str(item?.payload['toolName']) };
      });
    },
    catch: dbError,
  });

export const runStatusOf = (db: T3, run: string): Effect.Effect<string, T3DbError> =>
  Effect.try({
    try: () => db.select({ status: Run.status }).from(Run).where(eq(Run.runId, run)).get()?.status ?? '',
    catch: dbError,
  });

// The input the run handed T3's submit tool (its `json`, unparsed); undefined when none.
export const submittedBy = (db: T3, run: string): Effect.Effect<unknown, T3DbError> =>
  Effect.try({
    try: () => {
      const items = db
        .select({ payload: TurnItem.payload })
        .from(TurnItem)
        .where(and(eq(TurnItem.runId, run), eq(TurnItem.type, 'dynamic_tool'), eq(TurnItem.status, 'completed')))
        .orderBy(desc(TurnItem.ordinal))
        .all();
      const item = items.find((i) => str(i.payload['toolName']).endsWith('t3_submit_output'));
      const input = item?.payload['input'];
      return typeof input === 'object' && input !== null ? (input as Record<string, unknown>)['json'] : undefined;
    },
    catch: dbError,
  });

// Whether T3 compacted the chat's context (it grew past what the model holds).
export const wasCompacted = (db: T3, thread: string): Effect.Effect<boolean, T3DbError> =>
  Effect.try({
    try: () => {
      const row = db
        .select({ id: TurnItem.turnItemId })
        .from(TurnItem)
        .where(and(eq(TurnItem.threadId, thread), eq(TurnItem.type, 'compaction')))
        .limit(1)
        .get();
      return row !== undefined;
    },
    catch: dbError,
  });

// The chat's runtime mode as T3 keeps it ('' when T3 shows no such chat).
export const modeOf = (db: T3, thread: string): Effect.Effect<string, T3DbError> =>
  Effect.try({
    try: () =>
      db.select({ mode: Thread.runtimeMode }).from(Thread).where(eq(Thread.threadId, thread)).get()?.mode ?? '',
    catch: dbError,
  });

// The model the chat's turns run on now ('' when T3 shows none).
export const modelOf = (db: T3, thread: string): Effect.Effect<string, T3DbError> =>
  Effect.try({
    try: () => {
      const row = db.select({ payload: Thread.payload }).from(Thread).where(eq(Thread.threadId, thread)).get();
      const selection = row?.payload['modelSelection'];
      return typeof selection === 'object' && selection !== null
        ? str((selection as Record<string, unknown>)['model'])
        : '';
    },
    catch: dbError,
  });

// Every T3 project's folder, removed ones too (T3 keeps a removed project's row).
export const projectsOf = (db: T3): Effect.Effect<{ path: string; deleted: boolean }[], T3DbError> =>
  Effect.try({
    try: () =>
      db
        .select({ path: Project.workspaceRoot, deleted: Project.deletedAt })
        .from(Project)
        .all()
        .map((r) => ({ path: r.path ?? '', deleted: Boolean(r.deleted) })),
    catch: dbError,
  });

// The agent's T3 projects (not deleted), with when a chat turn last ended in each (T3's time, null: none).
export const projectsEnded = (db: T3): Effect.Effect<{ root: string | null; ended: string | null }[], T3DbError> =>
  Effect.try({
    try: () =>
      db
        .select({ root: Project.workspaceRoot, ended: max(Run.completedAt) })
        .from(Project)
        .leftJoin(Thread, eq(Thread.projectId, Project.projectId))
        .leftJoin(Run, eq(Run.threadId, Thread.threadId))
        .where(isNull(Project.deletedAt))
        .groupBy(Project.projectId)
        .all(),
    catch: dbError,
  });
