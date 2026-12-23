// T3's database read-only, with what its rows mean (which run is open, which chat is a worker) and T3's time format.
// The one reader: the agent, the companion and the hub import it instead of keeping copies.
import { Database } from 'bun:sqlite';
import { and, desc, eq, inArray, isNull, not, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { drizzle, type SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite';
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import { Data, Effect } from 'effect';
import { join } from 'node:path';
import { errorText } from '@agentlab/platform/utils/text';
import { Message, Project, Request, Run, Thread } from './schema.ts';

export * from './schema.ts';

// A statement against T3's database failed (it is locked, missing or unreadable); the client reports T3 unreachable.
export class T3DbError extends Data.TaggedError('T3DbError')<{ cause: unknown }> {
  override get message(): string {
    return errorText(this.cause);
  }
}

export const dbError = (cause: unknown): T3DbError => new T3DbError({ cause });

// One statement of a reader that has several, run as an Effect.
export const query = <A>(run: () => A): Effect.Effect<A, T3DbError> => Effect.try({ try: run, catch: dbError });

// A run in one of these is over; any other status with no end time is in progress.
export const SETTLED = ['completed', 'cancelled', 'failed', 'interrupted', 'rolled_back'];
// A run in one of these is under way or about to be: named, so a status T3 adds later is not counted.
export const ACTIVE = ['queued', 'preparing', 'starting', 'running', 'waiting'];

export type T3 = SQLiteBunDatabase;

export function field(payload: AnySQLiteColumn, path: string): SQL<string | null> {
  return sql<string | null>`json_extract(${payload}, ${`$.${path}`})`;
}

// payload.text (NULL when the payload has none).
export function textOf(payload: AnySQLiteColumn): SQL<string | null> {
  return field(payload, 'text');
}

// A request the agent ends its turn with, answered by a plain message: T3 doesn't wait on it.
export function answeredByMessage(): SQL<boolean> {
  return sql<boolean>`coalesce(${field(Request.payload, 'responseCapability.type')} = 'message', 0)`;
}

// The lead chat of a worker chat (newer T3: lineage.parentThreadId; older: parentThreadId); pass an alias's payload.
export function parentOf(payload: AnySQLiteColumn): SQL<string | null> {
  return sql<string | null>`coalesce(${field(payload, 'lineage.parentThreadId')}, ${field(payload, 'parentThreadId')})`;
}

// T3's root-thread index expression, written as the index has it.
function rootOf(payload: SQL | AnySQLiteColumn): SQL {
  return sql`case when json_valid(${payload}) then json_extract(${payload}, '$.lineage.rootThreadId') end`;
}

// The chats `leads` started, on T3's root-thread index: a worker has its lead's root (one from before lineage has none).
export function startedBy(payload: AnySQLiteColumn, leads: readonly string[]): SQL {
  const root = rootOf(payload);
  const ids = [...leads];
  const theirs = sql`select ${rootOf(sql`l.payload_json`)} from ${Thread} as l where l.thread_id in ${ids}`;
  const family = sql`(${root} in ${ids} or ${root} in (${theirs}) or ${root} is null)`;
  return and(family, inArray(parentOf(payload), ids)) ?? sql`0`;
}

// A run with no end time yet, whatever its status says.
export function isOpen(): SQL {
  return isNull(Run.completedAt);
}

// isOpen() over every run, on three of T3's indexes: unfinished statuses, then finished ones with no end time (as written).
export function openAnywhere(): SQL {
  const unfinished = sql`select rowid from ${Run} where ${or(isNull(Run.status), notInArray(Run.status, SETTLED))}`;
  const executed = sql`select rowid from ${Run} where status <> 'queued' and not (status = 'cancelled' and json_extract(payload_json, '$.startedAt') is null) and completed_at is null`;
  const hidden = sql`select rowid from ${Run} where status in ('rolled_back', 'queued', 'cancelled') and status = 'cancelled' and completed_at is null`;
  return and(sql`${Run}.rowid in (${unfinished} union all ${executed} union all ${hidden})`, isOpen()) ?? sql`0`;
}

// A run with this status, found on a status index without reading the runs.
export function hasStatus(status: string): SQL {
  return sql`${Run}.rowid in (select rowid from ${Run} where ${eq(Run.status, status)})`;
}

// A run without a finished status, found on a status index without reading the runs.
export function notFinished(): SQL {
  return sql`${Run}.rowid in (select rowid from ${Run} where ${notInArray(Run.status, SETTLED)})`;
}

// A run that has neither an end time nor a finished status.
export function inProgress(): SQL {
  return and(notFinished(), isOpen()) ?? sql`0`;
}

// A run with no end time and one of the ACTIVE statuses (written out: T3's partial index of them takes no parameters).
export function isActive(): SQL {
  return and(isOpen(), sql`${Run.status} in (${sql.raw(ACTIVE.map((s) => `'${s}'`).join(', '))})`) ?? sql`0`;
}

// A chat started through T3's API (subagents, orchestrator workers, companion tasks), not by the owner.
export function isWorker(): SQL {
  return inArray(field(Thread.payload, 'creationSource'), ['mcp', 'provider']);
}

// A subagent's chat: part of its lead's, never a chat of its own.
export function isSubagent(): SQL {
  return sql`coalesce(${field(Thread.payload, 'lineage.relationshipToParent')}, '') = 'subagent'`;
}

// The root of T3's "Watch checks" project: every watch's check chat runs in a folder under it.
export function checksRoot(state: string): string {
  return join(state, 'checks');
}

// A chat outside the "Watch checks" project, found by its root and not its title: agentlab runs and answers the
// check chats itself, so the owner is never pinged or asked about them.
export function outsideChecks(checks: string): SQL {
  return sql`(${Thread.projectId} is null or ${Thread.projectId} not in (select ${Project.projectId} from ${Project} where ${Project.workspaceRoot} = ${checks}))`;
}

// A chat still open: not deleted, archived, marked settled or a subagent's, and outside the checks project.
export function isLive(checks: string): SQL {
  return (
    and(
      isNull(Thread.deletedAt),
      isNull(field(Thread.payload, 'archivedAt')),
      sql`coalesce(${field(Thread.payload, 'settledOverride')}, '') <> 'settled'`,
      not(isSubagent()),
      outsideChecks(checks),
    ) ?? sql`0`
  );
}

// A pending request that waits on the owner: its chat is live. Over Request joined to Thread; the "needs you" count
// and the chat list share it.
export function waitsOnOwner(checks: string): SQL {
  return and(eq(Request.status, 'pending'), isLive(checks)) ?? sql`0`;
}

// A message the owner typed in T3 itself (its app or web page).
export function typedInT3(): SQL {
  return sql`coalesce(${field(Message.payload, 'createdBy')}, '') = 'user'`;
}

// A message someone asked the agent: typed in T3, or sent through T3's API (the companion's); not T3's own notes.
export function isAsk(): SQL {
  return or(typedInT3(), sql`${field(Message.payload, 'creationSource')} = 'mcp'`) ?? sql`0`;
}

// T3's times (ISO 8601 in UTC, ending in Z) and epoch ms, both ways; compared as strings with T3's.
export { epochMs, stamp } from '@agentlab/platform/utils/time';

// statev2.sqlite read-only (T3 writes it all the time).
const openT3 = (path: string, timeoutMs: number) =>
  Effect.try({
    try: () => {
      const client = new Database(path, { readonly: true });
      client.run(`pragma busy_timeout = ${timeoutMs}`);
      return {
        db: drizzle({ client }),
        close: () => {
          client.close();
        },
      };
    },
    catch: dbError,
  });

// The owner's most recently active chat that is still open (one they started: never settled, archived, deleted, a
// worker's, a subagent's or a check's), or ''. Whatever agentlab does on its own may go here, nowhere else.
export const newestOwnerChat = (db: T3, checks: string): Effect.Effect<string, T3DbError> =>
  Effect.try({
    try: () => {
      const row = db
        .select({ id: Thread.threadId })
        .from(Thread)
        .where(and(isLive(checks), eq(field(Thread.payload, 'createdBy'), 'user'), sql`coalesce(${isWorker()}, 0) = 0`))
        .orderBy(desc(Thread.updatedAt))
        .limit(1)
        .get();
      return row?.id ?? '';
    },
    catch: dbError,
  });

// Whether the chat is still open (see isLive), whoever started it.
export const isOpenChat = (db: T3, thread: string, checks: string): Effect.Effect<boolean, T3DbError> =>
  Effect.try({
    try: () =>
      db
        .select({ id: Thread.threadId })
        .from(Thread)
        .where(and(eq(Thread.threadId, thread), isLive(checks)))
        .get() !== undefined,
    catch: dbError,
  });

// Runs `read` on the database open for that one use and closed after.
export const readT3 = <A, E>(
  path: string,
  read: (db: T3) => Effect.Effect<A, E>,
  timeoutMs = 5000,
): Effect.Effect<A, E | T3DbError> =>
  Effect.acquireUseRelease(
    openT3(path, timeoutMs),
    ({ db }) => read(db),
    ({ close }) => Effect.sync(close),
  );
