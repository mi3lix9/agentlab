// What a companion reads of its chats in T3's database, answered by the agent's Accounts app over the companion's
// bridge (contracts' `bridge.read`, `bridge.record`, `bridge.routing`): a chat's snapshot, the chats with an open run,
// what a side answer tells of a chat, the projects.
import { readKey, type ChatRecord, type Routing, type Snapshot } from '@agentlab/core/bridge';
import { isRecord } from '@agentlab/core/json';
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import { and, asc, desc, eq, gt, inArray, isNull, like, max, not, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { Effect } from 'effect';
import { stopCause } from '../ended.ts';
import {
  answeredByMessage,
  dbError,
  epochMs,
  field,
  isAsk,
  isOpen,
  parentOf,
  query,
  textOf,
  typedInT3,
  type T3,
  type T3DbError,
} from './index.ts';
import { fromRun } from './limits.ts';
import { Message, Project, Request, Run, Thread, TurnItem } from './schema.ts';
import { closedBy, settled } from './stopped.ts';

type Json = Record<string, unknown>;

export type { Snapshot };

// What snapshotIn reads; the rest of a Snapshot is judged from it (chatSnapshot).
type Read = Omit<Snapshot, 'last_cut' | 'interrupted_cut' | 'error' | 'limit' | 'closed'>;

// A worker chat of a lead: [thread id, title, updated_at, has an open run].
export type Child = [string, string | null, string | null, boolean];

function isJson(v: unknown): v is Json {
  return isRecord(v);
}

function list(v: unknown): Json[] {
  return Array.isArray(v) ? v.filter(isJson) : [];
}

// [status, completed_at] of each chat's latest run, an open one first, then by completion.
const lastRuns = (db: T3, tids: string[]): Effect.Effect<Map<string, [string | null, string | null]>, T3DbError> =>
  Effect.try({
    try: () => {
      const ranked = db
        .select({
          thread: Run.threadId,
          status: Run.status,
          done: Run.completedAt,
          rn: sql<number>`row_number() over (partition by ${Run.threadId} order by (${Run.completedAt} is null) desc, ${Run.completedAt} desc)`.as(
            'rn',
          ),
        })
        .from(Run)
        .where(inArray(Run.threadId, tids))
        .as('ranked');
      const rows = db.select().from(ranked).where(eq(ranked.rn, 1)).all();
      return new Map(rows.map((r): [string, [string | null, string | null]] => [r.thread, [r.status, r.done]]));
    },
    catch: dbError,
  });

const NATIVE_AGENT = /native-thread.*?([0-9a-f]{12,})$/;
const SUBAGENT_STALE_MS = 20 * MINUTE_MS;

// A Claude subagent's chat has no T3 runs: it is working until the lead hears its report (by its agent id).
function subagentBusy(wTid: string, updated: string | null, reported: readonly string[], now?: number): boolean {
  const m = NATIVE_AGENT.exec(wTid);
  const id = m?.[1];
  if (!id) return false;
  if (reported.some((text) => text.includes(id))) return false;
  return (now ?? Date.now()) - epochMs(updated) < SUBAGENT_STALE_MS;
}

// The text of the chat's latest ask when the owner typed it in T3; null when the companion sent it.
const lastAsk = (db: T3, tid: string): Effect.Effect<string | null, T3DbError> =>
  Effect.try({
    try: () => {
      const row = db
        .select({ typed: typedInT3(), text: textOf(Message.payload) })
        .from(Message)
        .where(and(eq(Message.threadId, tid), eq(Message.role, 'user'), isAsk()))
        .orderBy(desc(Message.createdAt))
        .limit(1)
        .get();
      return row && Number(row.typed) ? (row.text ?? '') : null;
    },
    catch: dbError,
  });

// The worker chats of each lead in `leads`: one scan of the chats, however many leads.
export const workersOf = (db: T3, leads: string[]): Effect.Effect<Map<string, Child[]>, T3DbError> =>
  Effect.try({
    try: () => {
      const out = new Map<string, Child[]>(leads.map((t) => [t, []]));
      if (!leads.length) return out;
      const child = alias(Thread, 'child');
      const running = sql<number>`exists (select 1 from ${Run} where ${Run.threadId} = ${child.threadId} and ${Run.completedAt} is null)`;
      const parent = parentOf(child.payload);
      const rows = db
        .select({ id: child.threadId, title: child.title, running, updated: child.updatedAt, parent })
        .from(child)
        .where(leads.length === 1 ? eq(parent, leads[0] ?? '') : inArray(parent, leads))
        .all();
      for (const r of rows) out.get(r.parent ?? '')?.push([r.id, r.title, r.updated, Boolean(Number(r.running))]);
      return out;
    },
    catch: dbError,
  });

// One chat's read (its new answers after `sinceIso`); `children` when workersOf already read them.
function snapshotIn(
  db: T3,
  tid: string,
  sinceIso: string,
  now: number,
  children?: Child[],
): Effect.Effect<Read, T3DbError> {
  return Effect.gen(function* snapshotIn() {
    const openRun = yield* query(() =>
      db
        .select({ id: Run.runId, startedAt: field(Run.payload, 'startedAt') })
        .from(Run)
        .where(and(eq(Run.threadId, tid), isOpen()))
        .limit(1)
        .get(),
    );
    const msgs = (yield* query(() =>
      db
        .select({ id: Message.messageId, at: Message.createdAt, text: textOf(Message.payload) })
        .from(Message)
        .where(
          and(
            eq(Message.threadId, tid),
            eq(Message.role, 'assistant'),
            eq(Message.streaming, 0),
            gt(Message.createdAt, sinceIso),
          ),
        )
        .orderBy(asc(Message.createdAt))
        .all(),
    )).map((m): [string, string | null, string | null] => [m.id, m.at, m.text]);
    const pending = (yield* query(() =>
      db
        .select({ id: Request.runtimeRequestId, kind: Request.kind, byMessage: answeredByMessage() })
        .from(Request)
        .where(and(eq(Request.threadId, tid), eq(Request.status, 'pending')))
        .all(),
    )).map((r) => ({ id: r.id, kind: r.kind, byMessage: Boolean(Number(r.byMessage)) }));
    const items = new Map<string, Json>();
    if (pending.length) {
      const recent = (yield* query(() =>
        db
          .select({ payload: TurnItem.payload })
          .from(TurnItem)
          .where(and(eq(TurnItem.threadId, tid), like(TurnItem.type, '%request%')))
          .orderBy(desc(TurnItem.ordinal))
          .limit(20)
          .all(),
      )).map((r) => r.payload);
      for (const p of pending) {
        const found = recent.find((it) => it['requestId'] === p.id);
        if (found) items.set(p.id, found);
      }
    }
    const found = children ?? (yield* workersOf(db, [tid])).get(tid) ?? [];
    // what the lead was told, read only when a Claude subagent's report could be among it
    const reported = found.some(([id]) => NATIVE_AGENT.test(id))
      ? (yield* query(() =>
          db
            .select({ text: textOf(Message.payload) })
            .from(Message)
            .where(and(eq(Message.threadId, tid), eq(Message.role, 'user')))
            .all(),
        )).map((r) => r.text ?? '')
      : [];
    const workers = found.map(([id, title, updated, open]): [string, string | null, boolean] => [
      id,
      title,
      open || subagentBusy(id, updated, reported, now),
    ]);
    const typed = yield* lastAsk(db, tid);
    const chats = [tid, ...workers.map(([w]) => w)];
    const runs = yield* lastRuns(db, chats);
    const lastRun = runs.get(tid);
    const interrupted = chats
      .map((t) => runs.get(t))
      .filter((r): r is [string | null, string | null] => r?.[0] === 'interrupted' && Boolean(r[1]))
      .map((r) => r[1] ?? '');
    const rows = yield* query(() =>
      db
        .select({ id: Thread.threadId, title: Thread.title, payload: Thread.payload })
        .from(Thread)
        .where(inArray(Thread.threadId, chats))
        .all(),
    );
    const payloads = new Map(rows.map((r) => [r.id, r.payload]));
    const title = rows.find((r) => r.id === tid)?.title ?? null;
    const requested =
      (yield* query(() =>
        db
          .select({ at: max(Run.requestedAt) })
          .from(Run)
          .where(eq(Run.threadId, tid))
          .get(),
      ))?.at ?? null;
    const lead = payloads.get(tid);
    const prs = lead ? list(lead['pullRequests']) : [];
    for (const [w] of workers) {
      const pl = payloads.get(w);
      if (!pl) continue;
      prs.push(...list(pl['pullRequests']));
      if (isJson(pl['branchPullRequest'])) prs.push(pl['branchPullRequest']);
    }
    return {
      running: Boolean(openRun),
      started: Boolean(openRun?.startedAt),
      last_status: lastRun?.[0] ?? null,
      last_done: lastRun?.[1] ?? null,
      requested,
      messages: msgs,
      requests: pending
        .filter((p) => !p.byMessage)
        .map((p): [string, string | null, Json] => [p.id, p.kind, items.get(p.id) ?? {}]),
      asked: pending.filter((p) => p.byMessage).map((p) => items.get(p.id) ?? {}),
      workers,
      prs,
      interrupted_at: interrupted.length ? (interrupted.sort().at(-1) ?? null) : null,
      typed,
      title,
    };
  });
}

// The chat's latest `error` turn item, as T3 wrote it (JSON), or ''.
const runErrorIn = (db: T3, tid: string): Effect.Effect<string, T3DbError> =>
  Effect.try({
    try: () => {
      const payload = db
        .select({ payload: TurnItem.payload })
        .from(TurnItem)
        .where(and(eq(TurnItem.threadId, tid), eq(TurnItem.type, 'error')))
        .orderBy(desc(TurnItem.ordinal))
        .limit(1)
        .get()?.payload;
      return payload ? JSON.stringify(payload) : '';
    },
    catch: dbError,
  });

// The chats with an open run, and their parents.
const openChatsIn = (db: T3): Effect.Effect<string[], T3DbError> =>
  Effect.try({
    try: () => {
      const rows = db
        .select({ thread: Run.threadId, parent: field(Thread.payload, 'lineage.parentThreadId') })
        .from(Run)
        .leftJoin(Thread, eq(Thread.threadId, Run.threadId))
        .where(isOpen())
        .all();
      return [...new Set(rows.flatMap((r) => [r.thread, r.parent]).filter((t): t is string => Boolean(t)))];
    },
    catch: dbError,
  });

// A chat's snapshot at `now`: its read, its last run's error when that failed, whether a usage limit stopped that run
// (from its error item and its last answer), and who cut a cancelled or interrupted run (`restart`: when the running
// T3 server started, epoch ms).
function chatSnapshot(
  db: T3,
  tid: string,
  since: string,
  now: number,
  restart: number,
  kids?: Child[],
): Effect.Effect<Snapshot, T3DbError> {
  return Effect.gen(function* chatSnapshot() {
    const read = yield* snapshotIn(db, tid, since, now, kids);
    const error = read.last_status === 'failed' ? yield* runErrorIn(db, tid) : '';
    const ended = read.last_status === 'failed' || read.last_status === 'completed';
    const stopped = read.last_done ? epochMs(read.last_done) : now;
    const cut = (at: string | null) => (at ? stopCause({ ended: epochMs(at) }, restart, now) : null);
    return {
      ...read,
      last_cut: read.last_status === 'cancelled' ? cut(read.last_done) : null,
      interrupted_cut: cut(read.interrupted_at),
      error,
      limit: ended ? fromRun(error, [yield* lastAnswer(db, tid)], stopped) : [false, null],
      closed: yield* closedIn(db, tid),
    };
  });
}

// Why the chat is closed in T3 ('' while it is open).
function closedIn(db: T3, tid: string): Effect.Effect<string, T3DbError> {
  return Effect.gen(function* closedIn() {
    const row = yield* query(() =>
      db
        .select({ deleted: Thread.deletedAt, payload: Thread.payload, parent: parentOf(Thread.payload) })
        .from(Thread)
        .where(eq(Thread.threadId, tid))
        .get(),
    );
    return closedBy(row ?? null);
  });
}

export interface ChatsRead {
  snapshots: Record<string, Snapshot>; // by readKey(thread, since)
  open: string[];
}

// One companion pass's reads, in one opening of the database: each chat's snapshot by `[thread, since]`, and the chats
// with an open run.
export function readChats(
  db: T3,
  chats: readonly [string, string][],
  now: number,
  restart: number,
): Effect.Effect<ChatsRead, T3DbError> {
  return Effect.gen(function* readChats() {
    const kids = yield* workersOf(db, [...new Set(chats.map(([t]) => t))]);
    const snapshots: Record<string, Snapshot> = {};
    for (const [tid, since] of chats)
      snapshots[readKey(tid, since)] = yield* chatSnapshot(db, tid, since, now, restart, kids.get(tid));
    return { snapshots, open: yield* openChatsIn(db) };
  });
}

// What a side answer and a status reply tell of a chat, with its run that ended last and why that chat counts as
// settled ('' while it does not; ['', ''] with none): the Accounts app adds a cancelled restart.
export function chatRecord(
  db: T3,
  tid: string,
): Effect.Effect<Omit<ChatRecord, 'pause_closed'> & { ended: [string, string] }, T3DbError> {
  return Effect.gen(function* chatRecord() {
    const workers = ((yield* workersOf(db, [tid])).get(tid) ?? []).map(([w]) => w);
    return {
      open_since: yield* openRunSince(db, tid),
      last_answer: yield* lastAnswer(db, tid),
      question: yield* waitingQuestion(db, tid),
      first_ask: yield* firstAsk(db, tid),
      asks: yield* said(db, tid, 'user', 6),
      said: yield* said(db, tid, 'assistant', 12),
      steps: (yield* stepsOf(db, [tid], 6)).get(tid) ?? [],
      worker_steps: Object.fromEntries(yield* stepsOf(db, workers, 2)),
      ended: yield* lastEnded(db, tid),
    };
  });
}

// The chat's run that ended last, and why its chat counts as settled ('' while it does not); ['', ''] with none.
function lastEnded(db: T3, tid: string): Effect.Effect<[run: string, settledBy: string], T3DbError> {
  return Effect.gen(function* lastEnded() {
    const last = yield* query(() =>
      db
        .select({ run: Run.runId })
        .from(Run)
        .where(and(eq(Run.threadId, tid), not(isOpen())))
        .orderBy(desc(Run.completedAt))
        .limit(1)
        .get(),
    );
    return last ? [last.run, (yield* settled(db, [last.run]))[last.run] ?? ''] : ['', ''];
  });
}

const STEP_TEXT: Readonly<Record<string, string>> = {
  reasoning: 'text',
  assistant_message: 'text',
  command_execution: 'input',
  dynamic_tool: 'title',
};

// Each chat's latest steps, oldest first: what it thought, said and ran, one short line each.
const stepsOf = (db: T3, tids: string[], limit: number): Effect.Effect<Map<string, string[]>, T3DbError> =>
  Effect.try({
    try: () => {
      const out = new Map<string, string[]>(tids.map((t) => [t, []]));
      if (!tids.length) return out;
      const ranked = db
        .select({
          thread: TurnItem.threadId,
          type: TurnItem.type,
          status: TurnItem.status,
          payload: TurnItem.payload,
          rn: sql<number>`row_number() over (partition by ${TurnItem.threadId} order by ${TurnItem.ordinal} desc)`.as(
            'rn',
          ),
        })
        .from(TurnItem)
        .where(and(inArray(TurnItem.threadId, tids), inArray(TurnItem.type, Object.keys(STEP_TEXT))))
        .as('ranked');
      const rows = db
        .select()
        .from(ranked)
        .where(sql`${ranked.rn} <= ${limit}`)
        .orderBy(asc(ranked.thread), desc(ranked.rn))
        .all();
      for (const r of rows) {
        const type = r.type ?? '';
        const key = STEP_TEXT[type] ?? 'text';
        const value = r.payload[key];
        const text = (
          typeof value === 'string' ? value : value === undefined || value === null ? '' : JSON.stringify(value)
        )
          .replaceAll('\n', ' ')
          .trim();
        if (text) {
          out
            .get(r.thread)
            ?.push(`${type.replaceAll('_', ' ')}${r.status === 'failed' ? ' (failed)' : ''}: ${text.slice(0, 200)}`);
        }
      }
      return out;
    },
    catch: dbError,
  });

// The chat's latest finished messages by `role`, oldest first: [created_at, text with its whitespace collapsed].
const said = (db: T3, tid: string, role: string, limit: number): Effect.Effect<[string | null, string][], T3DbError> =>
  Effect.try({
    try: () => {
      const rows = db
        .select({ at: Message.createdAt, text: textOf(Message.payload) })
        .from(Message)
        .where(and(eq(Message.threadId, tid), eq(Message.role, role), eq(Message.streaming, 0)))
        .orderBy(desc(Message.createdAt))
        .limit(limit)
        .all();
      return rows
        .toReversed()
        .map((r): [string | null, string] => [r.at, (r.text ?? '').split(/\s+/).filter(Boolean).join(' ')]);
    },
    catch: dbError,
  });

// The chat's first message from its owner (what it was asked), or ''.
const firstAsk = (db: T3, tid: string): Effect.Effect<string, T3DbError> =>
  Effect.try({
    try: () =>
      db
        .select({ text: textOf(Message.payload) })
        .from(Message)
        .where(and(eq(Message.threadId, tid), eq(Message.role, 'user')))
        .orderBy(asc(Message.createdAt))
        .limit(1)
        .get()?.text ?? '',
    catch: dbError,
  });

// When the chat's oldest open run was asked for, or null with none.
const openRunSince = (db: T3, tid: string): Effect.Effect<string | null, T3DbError> =>
  Effect.try({
    try: () =>
      db
        .select({ at: Run.requestedAt })
        .from(Run)
        .where(and(eq(Run.threadId, tid), isOpen()))
        .orderBy(asc(Run.requestedAt))
        .limit(1)
        .get()?.at ?? null,
    catch: dbError,
  });

const lastAnswer = (db: T3, tid: string): Effect.Effect<string, T3DbError> =>
  Effect.try({
    try: () =>
      db
        .select({ text: textOf(Message.payload) })
        .from(Message)
        .where(and(eq(Message.threadId, tid), eq(Message.role, 'assistant'), eq(Message.streaming, 0)))
        .orderBy(desc(Message.createdAt))
        .limit(1)
        .get()?.text ?? '',
    catch: dbError,
  });

// An open question box; a question answered by message just takes the next message.
const waitingQuestion = (db: T3, tid: string): Effect.Effect<boolean, T3DbError> =>
  Effect.try({
    try: () =>
      Boolean(
        db
          .select({ id: Request.runtimeRequestId })
          .from(Request)
          .where(
            and(
              eq(Request.threadId, tid),
              eq(Request.kind, 'user_input'),
              eq(Request.status, 'pending'),
              not(answeredByMessage()),
            ),
          )
          .limit(1)
          .get(),
      ),
    catch: dbError,
  });

// The repositories of a chat's pull requests, lower case.
function reposOf(payload: Json): string[] {
  const repos = list(payload['pullRequests']).map((pr) => pr['repository']);
  return [...new Set(repos.filter((r): r is string => typeof r === 'string' && r !== '').map((r) => r.toLowerCase()))];
}

// T3's projects and its newest chats (up to `limit`), for routing a new chat.
export const routing = (db: T3, limit: number): Effect.Effect<Routing, T3DbError> =>
  Effect.try({
    try: () => {
      const projects = db
        .select({ id: Project.projectId, title: Project.title, root: Project.workspaceRoot })
        .from(Project)
        .where(isNull(Project.deletedAt))
        .all();
      const chats = db
        .select({ project: Thread.projectId, title: Thread.title, payload: Thread.payload })
        .from(Thread)
        .where(isNull(Thread.deletedAt))
        .orderBy(desc(Thread.createdAt))
        .limit(limit)
        .all()
        .map((c) => ({ project: c.project, title: c.title, repos: reposOf(c.payload) }));
      return { projects, chats };
    },
    catch: dbError,
  });
