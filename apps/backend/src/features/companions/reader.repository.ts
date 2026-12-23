// A companion's companion.db, read-only for the hub (the companion writes it all the time; its schema is
// @agentlab/platform/companion's): each read opens it, reads, and closes it. The board, which every list screen reads, is
// kept until the database changes. A database that is missing or can't be read right now reads as
// empty: the screens show the companion without its work rather than fail.
import { Database as Sqlite } from 'bun:sqlite';
import { events, messages, type Label } from '@agentlab/platform/companion';
import { TEAM_EVENT_KINDS, VACATION_EVENT_KINDS } from '@agentlab/core/vacation-rules';
import { and, asc, count, desc, eq, inArray, isNull, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { Context, Effect, Layer } from 'effect';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Database, type Db } from '@/core/database.ts';
import { Runner } from '@/core/runner.ts';
import { settings as settingsTable } from './schema.ts';
import { pollOptions, pollVoters, pollsTable as polls } from '@/features/posts/index.ts';
import { chatSteps, trace, type Other, type TraceLine } from '@/features/conversations/index.ts';
import { pullLabels, pulls, reviews } from '@/features/reviews/index.ts';
import { schema, TasksReaderRepository } from '@/features/tasks/index.ts';
import {
  caseless,
  caseWhere,
  CARD,
  cardOf,
  decisionRow,
  EMPTY,
  escapeLike,
  eventRow,
  needsWhere,
  EVENTS_SHOWN,
  MESSAGES_SHOWN,
  OUTCOME,
  POLLS_SHOWN,
  pollRecord,
  pullRecord,
  sentEvent,
  sentRow,
  TASKS_SHOWN,
  type Board,
  type CasePage,
  type CaseShow,
  type Json,
  type Task,
  type TaskCounts,
  type TaskKind,
  type TaskOutcome,
  type TaskPage,
} from './utils/companion-db.ts';

const { decisions, tasks, thread } = schema;

// What the hub reads of one companion's database, each read on a connection of its own.
export interface CompanionReads {
  readonly path: string;
  // the companion's settings as stored (its settings table), with their version; none for a companion that never ran
  settings(): { values: Record<string, unknown>; version: number };
  // everything list screens need (with `detail`, each task's ledger and conversation too): one answer for all, not to change
  board(detail: boolean): Board;
  // what waits for the owner's yes or no (and how the hub's answers turned out), oldest first
  decisions(): ReturnType<typeof decisionRow>[];
  // the newest tasks whose title or asker holds every word (any case), without their ledger: the hub's search
  find(words: string, limit: number): Task[];
  // a page of cases and every filter's count, read with COUNT queries (never every task)
  cases(show: CaseShow, limit: number): CasePage;
  // one task with its ledger and conversation, and the polls the companion page reads; undefined when there is none
  task(id: string): [Task, Json[]] | undefined;
  // a page of tasks (of a kind, by how it went, asked by `who`: '' is the owner, undefined anyone) and every filter's
  // count over all of them, read with grouped COUNT queries
  // `q`: only those whose title or asker holds every word, or that review the pull request it names
  tasks(
    kind: TaskKind,
    outcome: TaskOutcome,
    who: string | undefined,
    page: number,
    limit: number,
    q?: string,
  ): TaskPage;
  // the review's timeline (conversations' trace); undefined when the task is not a review
  trace(id: string): TraceLine[] | undefined;
  // what the chat state manager did to the task's T3 chat, oldest first (any task, empty when it did nothing)
  chatSteps(id: string): TraceLine[];
  pull(id: string): Json | undefined;
  pollOpen(id: string): boolean;
  // the case's thread was saved: there is something to copy again
  hasThread(task: string): boolean;
  // which of these T3 chats are this companion's tasks'
  t3Chats(chats: readonly string[]): Set<string>;
  // the task whose T3 chat this is, undefined when none
  taskOfThread(chat: string): { id: string; title: string } | undefined;
}

// A database's board as last read, and how its files looked then.
interface KeptBoard {
  readonly files: string;
  readonly boards: Map<boolean, Board>; // by `detail`
}

// Files changed this short a time ago may change again without their time saying so.
const SETTLED_MS = 50;

export class CompanionsReaderRepository extends Context.Service<
  CompanionsReaderRepository,
  { readonly open: (folder: string) => CompanionReads } // a companion's data folder
>()('agentlab/companions/CompanionsReaderRepository', {
  make: Effect.gen(function* make() {
    const ledgers = yield* TasksReaderRepository;
    const run = yield* Runner;

    // The newest cards (those `where` picks, after the newest `offset`); with `ledger`, each with its ledger items and
    // its case's conversation (one query each for all of them).
    const readTasks = (ledger: boolean, where: SQL | undefined, limit: number, offset: number) =>
      Effect.gen(function* readingTasks() {
        const db = yield* Database;
        const q = db
          .select({ ...CARD, you: sql<number>`${needsWhere()}` })
          .from(tasks)
          .$dynamic();
        const filtered = where ? q.where(where) : q;
        const rows = filtered.orderBy(desc(tasks.createdMs), desc(tasks.id)).limit(limit).offset(offset).all();
        const ids = rows.map((r) => r.id);
        const items = ledger ? yield* ledgers.itemsOf(ids) : new Map<string, Json[]>();
        const lines = ledger ? yield* ledgers.linesOf(ids) : new Map<string, Json[]>();
        return rows.map((r): Task => ({
          ...cardOf(r, Boolean(r.you)),
          items: items.get(r.id) ?? [],
          conversation: lines.get(r.id) ?? [],
        }));
      });

    // Is the messages table there with the columns that say where a message is (a database the companion has not migrated
    // yet reads as having no messages)?
    const hasMessages = (db: Db): boolean =>
      db.all(sql`select 1 from pragma_table_info('messages') where name = 'why'`).length > 0;

    // Vacation mode's and the team watch's events have a page of their own; the feed shows none of them.
    // A review's trace steps show on the review's case screen only.
    const OWN_PAGE = [...VACATION_EVENT_KINDS, ...TEAM_EVENT_KINDS, 'trace'];

    // The activity feed, newest first: what happened (the events) and the messages that went out, each message one line:
    // a notice to the owner only when it did not go.
    const readEvents = Effect.gen(function* readingEvents() {
      const db = yield* Database;
      const happened = db
        .select()
        .from(events)
        .where(or(isNull(events.kind), notInArray(events.kind, [...OWN_PAGE, 'sent'])))
        .orderBy(desc(events.at), desc(events.id))
        .limit(EVENTS_SHOWN)
        .all()
        .map(eventRow);
      const went = hasMessages(db)
        ? db
            .select()
            .from(messages)
            .where(or(ne(messages.source, 'notice'), eq(messages.ok, false)))
            .orderBy(desc(messages.at), desc(messages.id))
            .limit(EVENTS_SHOWN)
            .all()
            .map(sentEvent)
        : [];
      return [...happened, ...went].sort((a, b) => b.at - a.at).slice(0, EVENTS_SHOWN);
    });

    const readVacation = Effect.gen(function* readingVacation() {
      const db = yield* Database;
      return db
        .select()
        .from(events)
        .where(inArray(events.kind, OWN_PAGE))
        .orderBy(desc(events.at), desc(events.id))
        .limit(EVENTS_SHOWN)
        .all()
        .map(eventRow);
    });

    // The newest messages that went out; none from a database the companion has not migrated to the messages table yet.
    const readSent = Effect.gen(function* readingSent() {
      const db = yield* Database;
      if (!hasMessages(db)) return [];
      return db
        .select()
        .from(messages)
        .orderBy(desc(messages.at), desc(messages.id))
        .limit(MESSAGES_SHOWN)
        .all()
        .map(sentRow);
    });

    // Open polls first, then the latest closed ones, each with its options and their voters.
    const readPolls = Effect.gen(function* readingPolls() {
      const db = yield* Database;
      const found = db.select().from(polls).orderBy(desc(polls.open), desc(polls.closes)).limit(POLLS_SHOWN).all();
      const ids = found.map((p) => p.id);
      const options = ids.length
        ? Map.groupBy(
            db
              .select()
              .from(pollOptions)
              .where(inArray(pollOptions.pollId, ids))
              .orderBy(asc(pollOptions.pollId), asc(pollOptions.position))
              .all(),
            (o) => o.pollId,
          )
        : new Map<string, (typeof pollOptions.$inferSelect)[]>();
      const voters = ids.length
        ? Map.groupBy(
            db
              .select()
              .from(pollVoters)
              .where(inArray(pollVoters.pollId, ids))
              .orderBy(asc(pollVoters.pollId), asc(pollVoters.option), asc(pollVoters.position))
              .all(),
            (v) => `${v.pollId}/${v.option}`,
          )
        : new Map<string, (typeof pollVoters.$inferSelect)[]>();
      return found.map((p) =>
        pollRecord(
          p,
          (options.get(p.id) ?? []).map((o) => ({
            label: o.label,
            votes: o.votes,
            voters: (voters.get(`${p.id}/${o.position}`) ?? []).map((v) => ({ name: v.name, avatar: v.avatar })),
          })),
        ),
      );
    });

    // The labels of these pull requests, by pull request.
    const labelsOf = (db: Db, ids: string[]): Map<string, Label[]> => {
      const out = new Map<string, Label[]>();
      if (!ids.length) return out;
      const rows = db
        .select()
        .from(pullLabels)
        .where(inArray(pullLabels.pullId, ids))
        .orderBy(asc(pullLabels.pullId), asc(pullLabels.position))
        .all();
      for (const l of rows) out.set(l.pullId, [...(out.get(l.pullId) ?? []), { name: l.name, color: l.color }]);
      return out;
    };

    // Open pull requests, newest activity first.
    const readPulls = Effect.gen(function* readingPulls() {
      const db = yield* Database;
      const found = db.select().from(pulls).orderBy(desc(pulls.updated)).all();
      const labels = labelsOf(
        db,
        found.map((p) => p.id),
      );
      return found.map((p) => pullRecord(p, labels.get(p.id) ?? []));
    });

    // One read of the database at `path`; `fallback` when there is none or it can't be read now (the companion holds a
    // lock past the timeout, or it was made by a companion older than the hub).
    const read = <T>(path: string, fallback: T, program: Effect.Effect<T, never, Database>): T => {
      if (!existsSync(path)) return fallback;
      let client: Sqlite | undefined;
      try {
        client = new Sqlite(path, { readonly: true });
        client.run('pragma busy_timeout = 3000');
        return run.sync(Effect.provideService(program, Database, drizzle({ client })));
      } catch {
        return fallback;
      } finally {
        client?.close();
      }
    };

    const readBoard = (detail: boolean) =>
      Effect.gen(function* boarding(): Effect.fn.Return<Board, never, Database> {
        const db = yield* Database;
        return {
          tasks: yield* readTasks(detail, undefined, TASKS_SHOWN, 0),
          events: yield* readEvents,
          vacation: yield* readVacation,
          sent: yield* readSent,
          polls: yield* readPolls,
          pulls: yield* readPulls,
          decisions: db
            .select()
            .from(decisions)
            .where(inArray(decisions.state, ['waiting', 'deciding']))
            .orderBy(asc(decisions.atMs))
            .all()
            .map(decisionRow),
          taskCount: db.select({ n: count() }).from(tasks).get()?.n ?? 0,
        };
      });

    const kept = new Map<string, KeptBoard>();

    // What a commit changes: the database's file, or the log SQLite writes it to first. '' while they still change.
    const filesOf = (path: string): string => {
      const files = [path, `${path}-wal`].map((f) => statSync(f, { throwIfNoEntry: false }));
      const settled = files.every((f) => !f || Date.now() - f.mtimeMs > SETTLED_MS);
      return settled ? files.map((f) => (f ? `${f.dev}:${f.ino}:${f.size}:${f.mtimeMs}` : '')).join(' ') : '';
    };

    // The board at `path`, read again only when the database changed since.
    const keptBoard = (path: string, detail: boolean): Board => {
      const files = filesOf(path);
      let held = kept.get(path);
      if (!held || !files || held.files !== files) {
        held = { files, boards: new Map() };
        kept.set(path, held);
      }
      const board = held.boards.get(detail) ?? read(path, null, readBoard(detail));
      if (board) held.boards.set(detail, board);
      return board ?? EMPTY;
    };

    // The steps the chat state manager recorded on the task `id`: its chat settled or made active, and why.
    const readChatSteps = (id: string) =>
      Effect.gen(function* chatting() {
        const db = yield* Database;
        const rows = db
          .select()
          .from(events)
          .where(and(eq(events.task, id), eq(events.kind, 'trace')))
          .orderBy(asc(events.at), asc(events.id))
          .all()
          .map(eventRow);
        return chatSteps(rows);
      });

    // The review `id` as a timeline (conversations' trace): its events on its own key and on its request's, the review row
    // and the earlier and later reviews of the same pull request. None for a task that is not a review.
    const readTrace = (id: string) =>
      Effect.gen(function* tracing() {
        const db = yield* Database;
        const review = db.select().from(reviews).where(eq(reviews.taskId, id)).get();
        const status = db.select({ s: tasks.status }).from(tasks).where(eq(tasks.id, id)).get()?.s;
        if (!review || !status) return undefined;
        const keys = [id, ...(review.requestId ? [review.requestId] : [])];
        const happened = db
          .select()
          .from(events)
          .where(inArray(events.task, keys))
          .orderBy(asc(events.at), asc(events.id))
          .all()
          .map(eventRow);
        // another review of the pull request: its title, when it was asked for and how it ended
        const titleOf = (taskId: string): Other => {
          const t = db
            .select({ title: tasks.title, status: tasks.status, at: tasks.createdMs })
            .from(tasks)
            .where(eq(tasks.id, taskId))
            .get();
          const r = db.select().from(reviews).where(eq(reviews.taskId, taskId)).get();
          const blocking = (r?.counts?.blocking ?? 0) + (r?.counts?.open_blocking ?? 0);
          const ending = r?.published
            ? blocking
              ? 'changes requested'
              : 'approved'
            : t && OUTCOME.failed.includes(t.status)
              ? 'failed'
              : t && OUTCOME.done.includes(t.status)
                ? 'ended without a review'
                : 'in progress';
          return { id: taskId, title: t?.title ?? taskId, at: t?.at ?? 0, ending };
        };
        const later = db
          .select({ id: reviews.taskId })
          .from(reviews)
          .where(eq(reviews.rereviewOf, id))
          .all()
          .map((r) => titleOf(r.id));
        return trace({
          events: happened,
          ending: OUTCOME.done.includes(status) ? 'done' : OUTCOME.failed.includes(status) ? 'failed' : 'working',
          published: Boolean(review.published),
          link: review.publish?.url ?? '',
          earlier: review.rereviewOf ? titleOf(review.rereviewOf) : undefined,
          later,
        });
      });

    // The tasks that are reviews of a pull request the words name: owner/repo#N, repo#N, a pull request's URL.
    const reviewMatch = (words: string): SQL | undefined => {
      const url = /github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/i.exec(words);
      const named = /^([^\s#]+)#(\d+)$/.exec(words.trim());
      const [repo, number] = url ? [url[1], url[2]] : named ? [named[1], named[2]] : [];
      if (!repo || !number) return undefined;
      const same = repo.includes('/')
        ? sql`lower(${reviews.repo}) = ${repo.toLowerCase()}`
        : sql`lower(${reviews.repo}) like ${`%/${escapeLike(repo.toLowerCase())}`} escape '\\'`;
      return sql`${tasks.id} in (select ${reviews.taskId} from ${reviews} where ${same} and ${reviews.number} = ${Number(number)})`;
    };

    // The tasks whose title or asker holds every word (any case), or that are a review of the pull request the words name.
    const wordsMatch = (words: string): SQL | undefined => {
      const text = sql`lower(coalesce(nullif(${tasks.headline}, ''), ${tasks.title}) || ' ' || coalesce(${tasks.requester}, ''))`;
      const parts = words.split(/\s+/).filter(Boolean);
      const match = and(...parts.map((w) => sql`${text} like ${`%${escapeLike(w.toLowerCase())}%`} escape '\\'`));
      const review = reviewMatch(words);
      return review ? or(match, review) : match;
    };

    const open = (folder: string): CompanionReads => {
      const path = join(folder, 'companion.db');
      return {
        path,
        settings: () =>
          read(
            path,
            { values: {}, version: 0 },
            Effect.gen(function* settingsOf() {
              const db = yield* Database;
              const rows = db.select().from(settingsTable).all();
              return {
                values: Object.fromEntries(rows.map((r) => [r.key, r.value])),
                version: Math.max(0, ...rows.map((r) => r.version)),
              };
            }),
          ),
        board: (detail) => keptBoard(path, detail),
        decisions: () =>
          read(
            path,
            [],
            Effect.gen(function* deciding() {
              const db = yield* Database;
              return db.select().from(decisions).orderBy(asc(decisions.atMs)).all().map(decisionRow);
            }),
          ),
        find: (words, limit) => read(path, [], readTasks(false, wordsMatch(words), limit, 0)),
        cases: (show, limit) => {
          const none: CasePage = { counts: { you: 0, open: 0, all: 0 }, cases: [], total: 0 };
          return read(
            path,
            none,
            Effect.gen(function* casing() {
              const db = yield* Database;
              const counts = { you: 0, open: 0, all: 0 };
              for (const f of ['you', 'open', 'all'] as const) {
                counts[f] = db.select({ n: count() }).from(tasks).where(caseWhere(f)).get()?.n ?? 0;
              }
              const page = limit > 0 ? yield* readTasks(true, caseWhere(show), Math.min(limit, 500), 0) : [];
              // each case's open, by the filter's own SQL (its needs_you is read with the card)
              const flags = new Map(
                db
                  .select({ id: tasks.id, open: sql<number>`${caseWhere('open')}` })
                  .from(tasks)
                  .where(
                    inArray(
                      tasks.id,
                      page.map((t) => t.id),
                    ),
                  )
                  .all()
                  .map((r) => [r.id, Boolean(r.open)] as const),
              );
              const out = page.map((t) => ({ ...t, open: flags.get(t.id) ?? false }));
              return { counts, cases: out, total: counts[show] };
            }),
          );
        },
        task: (id) =>
          read(
            path,
            undefined,
            Effect.gen(function* oneTask() {
              const [found] = yield* readTasks(true, eq(tasks.id, id), 1, 0);
              return found ? ([found, yield* readPolls] as [Task, Json[]]) : undefined;
            }),
          ),
        trace: (id) => read(path, undefined, readTrace(id)),
        chatSteps: (id) => read(path, [], readChatSteps(id)),
        tasks: (kind, outcome, who, page, limit, q = '') => {
          const none: TaskPage = {
            counts: {
              kind: { all: 0, task: 0, review: 0, errand: 0 },
              outcome: { any: 0, done: 0, failed: 0, working: 0 },
              who: [],
            },
            tasks: [],
            total: 0,
            page: 0,
          };
          return read(
            path,
            none,
            Effect.gen(function* paging() {
              const db = yield* Database;
              const asker = sql<string>`coalesce(${tasks.requester}, '')`;
              const byKind = kind === 'all' ? [] : [eq(tasks.kind, kind)];
              const byOutcome = outcome === 'any' ? [] : [inArray(tasks.status, OUTCOME[outcome])];
              const byWho = who === undefined ? [] : [sql`${asker} = ${who}`];
              const found = q.trim() ? wordsMatch(q.trim()) : undefined;
              const byWords = found ? [found] : [];
              const countBy = (column: SQL | typeof tasks.kind, where: SQL[]): Map<string, number> =>
                new Map(
                  db
                    .select({ k: sql<string | null>`${column}`, n: count() })
                    .from(tasks)
                    .where(and(...where))
                    .groupBy(column)
                    .all()
                    .map((r) => [String(r.k ?? ''), r.n]),
                );
              const kinds = countBy(tasks.kind, [...byOutcome, ...byWho, ...byWords]);
              const statuses = countBy(sql`${tasks.status}`, [...byKind, ...byWho, ...byWords]);
              const asked = countBy(asker, []);
              const sum = (m: Map<string, number>): number => [...m.values()].reduce((a, b) => a + b, 0);
              const counts: TaskCounts = {
                kind: {
                  all: sum(kinds),
                  task: kinds.get('task') ?? 0,
                  review: kinds.get('review') ?? 0,
                  errand: kinds.get('errand') ?? 0,
                },
                outcome: {
                  any: sum(statuses),
                  done: OUTCOME.done.reduce((a, s) => a + (statuses.get(s) ?? 0), 0),
                  failed: OUTCOME.failed.reduce((a, s) => a + (statuses.get(s) ?? 0), 0),
                  working: OUTCOME.working.reduce((a, s) => a + (statuses.get(s) ?? 0), 0),
                },
                who: [...asked.keys()]
                  .sort((a, b) => Number(a !== '') - Number(b !== '') || caseless(a, b))
                  .map((name) => ({ name, count: asked.get(name) ?? 0 })),
              };
              const total = counts.kind[kind];
              const at = limit > 0 ? Math.max(0, Math.min(page, Math.floor((total - 1) / limit))) : 0;
              const filters = [...byKind, ...byOutcome, ...byWho, ...byWords];
              const shown =
                limit > 0
                  ? yield* readTasks(false, filters.length ? and(...filters) : undefined, limit, at * limit)
                  : [];
              return { counts, tasks: shown, total, page: at };
            }),
          );
        },
        pull: (id) =>
          read(
            path,
            undefined,
            Effect.gen(function* onePull() {
              const db = yield* Database;
              const p = db.select().from(pulls).where(eq(pulls.id, id)).get();
              return p ? pullRecord(p, labelsOf(db, [p.id]).get(p.id) ?? []) : undefined;
            }),
          ),
        pollOpen: (id) =>
          read(
            path,
            false,
            Effect.gen(function* open() {
              const db = yield* Database;
              return (
                db
                  .select({ id: polls.id })
                  .from(polls)
                  .where(and(eq(polls.id, id), eq(polls.open, true)))
                  .get() !== undefined
              );
            }),
          ),
        hasThread: (task) =>
          read(
            path,
            false,
            Effect.gen(function* threaded() {
              const db = yield* Database;
              return (
                db.select({ id: thread.id }).from(thread).where(eq(thread.task, task)).limit(1).get() !== undefined
              );
            }),
          ),
        taskOfThread: (chat) =>
          read(
            path,
            undefined,
            Effect.gen(function* ofThread() {
              const db = yield* Database;
              return db
                .select({ id: tasks.id, title: tasks.title })
                .from(tasks)
                .where(eq(tasks.threadId, chat))
                .limit(1)
                .get();
            }),
          ),
        t3Chats: (chats) => {
          if (!chats.length) return new Set();
          return read(
            path,
            new Set<string>(),
            Effect.gen(function* chatting() {
              const db = yield* Database;
              return new Set(
                db
                  .select({ chat: tasks.threadId })
                  .from(tasks)
                  .where(inArray(tasks.threadId, [...chats]))
                  .all()
                  .map((r) => r.chat),
              );
            }),
          );
        },
      };
    };

    return { open };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(TasksReaderRepository.layer));
}
