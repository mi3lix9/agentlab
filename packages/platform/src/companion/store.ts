// The companion's side of the companion <-> hub contract: opens companion.db (migrated, v1 folded into v2), writes its
// events and heartbeat.json, reads config.db (the hub's), keeps whatsapp-link.json while the owner links their
// phone. The features that own tables of it (tasks, posts' polls, reviews' pulls, settings) have repositories of their own.
import { Database } from 'bun:sqlite';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Effect } from 'effect';
import * as fs from '../files/fs.ts';
import { writeFileAtomic } from '../files/index.ts';
import { edge } from '../io/edge.ts';
import { SqliteError } from '../io/errors.ts';
import { and, desc, eq, getTableColumns, getTableName, gte, inArray, isNotNull, sql, type SQL } from 'drizzle-orm';
import { drizzle, type SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import type { SQLiteColumn, SQLiteTable } from 'drizzle-orm/sqlite-core';
import { movePollsPulls, moveToColumns } from './columns.ts';
import { fold } from './fold.ts';
import type { SentSource } from '@agentlab/core/sent-rules';
import { COMPANION_MIGRATIONS, LEGACY_COMPANION_MIGRATIONS } from './migrations.ts';
import { moveTimesToMs } from './times.ts';
import {
  WHATSAPP_LINK,
  events,
  instructions,
  messages,
  meta,
  noticePrefs,
  routingRules,
  store,
  type ConfigSnapshot,
  type Field,
  type Heartbeat,
  type Json,
  type WhatsappLink,
} from './tables.ts';

export const CONFIG_EVERY = 2_000; // ms a read of config.db is reused

export function noConfig(): ConfigSnapshot {
  return { notices: {}, rules: [], instructions: {} };
}

export function writeJsonFile(path: string, data: unknown, indent?: number): void {
  writeFileAtomic(path, JSON.stringify(data, null, indent));
}

const failure = (op: string, path: string) => (cause: unknown) => new SqliteError({ op, path, cause });

export function readJsonOr(path: string, fallback: unknown): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    return fallback;
  }
}

// A deep equality of JSON values (rows written before are skipped when unchanged).
export function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function now(): number {
  return Date.now();
}

// companion.db opened read-write in WAL mode with its foreign keys on, its schema migrated, its v1 rows folded into v2 and
// their JSON moved into columns (a backup taken first when anything is to change).
export function openCompanionDb(path: string): { db: SQLiteBunDatabase & { $client: Database }; client: Database } {
  const fresh = !existsSync(path);
  const client = edge.sync(
    Effect.try({ try: () => new Database(path, { create: true }), catch: failure('open', path) }),
  );
  try {
    client.run('pragma journal_mode = wal');
    client.run('pragma busy_timeout = 5000');
    client.run('pragma foreign_keys = on');
    const tracked = client
      .query("select name from sqlite_master where type = 'table' and name = '__drizzle_migrations'")
      .all().length;
    const ran = tracked ? (client.query('select count(*) as n from __drizzle_migrations').get() as { n: number }).n : 0;
    const next = COMPANION_MIGRATIONS[ran];
    if (!fresh && next) backup(client, path, next.name);
    addLateColumns(client);
    const db = drizzle({ client });
    // the one-time steps were written for the schema 0004 leaves: they run between it and the later migrations
    migrate(db, LEGACY_COMPANION_MIGRATIONS);
    fold(client, dirname(path));
    moveToColumns(client);
    movePollsPulls(client);
    migrate(db, COMPANION_MIGRATIONS);
    moveTimesToMs(client, () => {
      if (!fresh) backup(client, path, '0007_times_ms');
    });
    return { db, client };
  } catch (error) {
    client.close();
    throw error;
  }
}

// A copy of the database as it was before a migration: <dir>/.pre-ts/<step>/companion.db, the same mode.
function backup(client: Database, path: string, step: string): void {
  const dir = join(path, '..', '.pre-ts', step);
  const target = join(dir, 'companion.db');
  if (existsSync(target)) return;
  edge.sync(fs.mkdir(dir, { recursive: true, mode: 0o700 }));
  client.run(`vacuum into '${target.replaceAll("'", "''")}'`);
}

// A table an older companion made before a column existed gains it (with its default), as the Python one did. The
// tables v2 made anew are left out: the fold reads their v1 forms with every column they have.
function addLateColumns(client: Database): void {
  for (const table of COMPANION_TABLES) {
    const name = getTableName(table);
    const have = new Set((client.query(`pragma table_info("${name}")`).all() as { name: string }[]).map((c) => c.name));
    if (!have.size) continue;
    for (const col of Object.values(getTableColumns(table)) as SQLiteColumn[]) {
      // a *_ms column is made, with its values, by migration 0004
      if (have.has(col.name) || col.name.endsWith('_ms')) continue;
      const fallback = col.default;
      const kept =
        col.notNull && (typeof fallback === 'string' || typeof fallback === 'boolean')
          ? ` NOT NULL DEFAULT ${typeof fallback === 'string' ? `'${fallback}'` : fallback ? "'1'" : "'0'"}`
          : '';
      client.run(`alter table "${name}" add column "${col.name}" ${col.getSQLType()}${kept}`);
    }
  }
  // the one v1 column the baseline indexes, on a tasks table from before it (the fold reads the rest as they are)
  const v1 = new Set((client.query('pragma table_info(tasks)').all() as { name: string }[]).map((c) => c.name));
  if (v1.size && !v1.has('started') && !v1.has('created_ms'))
    client.run("alter table tasks add column started text not null default ''");
}

type Writer = SQLiteBunDatabase | Parameters<Parameters<SQLiteBunDatabase['transaction']>[0]>[0];

const COMPANION_TABLES: SQLiteTable[] = [events, store, meta];

function upsert(db: Writer, table: SQLiteTable, key: string[], rows: Json[]): void {
  if (!rows.length) return;
  const cols = getTableColumns(table);
  const set: Record<string, SQL> = {};
  for (const [name, col] of Object.entries(cols)) {
    if (!key.includes(name)) set[name] = sql.raw(`excluded."${col.name}"`);
  }
  const target = key.map((k) => cols[k]).filter((c) => c !== undefined);
  edge.sync(
    Effect.try({
      try: () => {
        db.insert(table).values(rows).onConflictDoUpdate({ target, set }).run();
      },
      catch: failure('upsert', getTableName(table)),
    }),
  );
}

// A message that went out, as CompanionStore.sent takes it: who and where (`to`), what it said, the files, the chat app's
// link to it, and what produced it (`source`; `task` the key of its task or case). `channel`, `ts` and `thread` say where
// it is, `why` what the chat app said when it took none (`ok` false).
export interface SentMessage {
  source: SentSource;
  task?: string | undefined;
  to: string;
  title: string;
  text?: string | undefined;
  files?: readonly string[] | undefined;
  link?: string | undefined;
  ok?: boolean | undefined;
  channel?: string | undefined;
  ts?: string | null | undefined;
  thread?: string | null | undefined;
  why?: string | undefined;
}

const PRUNE_BATCH = 5_000; // rows one DELETE of `prune` removes
export const MESSAGE_TEXT_MAX = 20_000; // a message is kept whole up to here (the activity feed's detail keeps 4,000)

export interface StoreOptions {
  name: string;
  agent: string;
  dir: string;
  schema: readonly Field[];
}

export class CompanionStore {
  readonly name: string;
  readonly agent: string;
  readonly dir: string;
  readonly since = now();
  readonly schema: readonly Field[];
  readonly db: SQLiteBunDatabase & { $client: Database };
  private readonly client: Database;
  private configRead: [number, ConfigSnapshot] = [0, noConfig()];

  constructor(opts: StoreOptions) {
    this.name = opts.name;
    this.agent = opts.agent;
    this.dir = opts.dir;
    this.schema = opts.schema;
    edge.sync(fs.mkdir(opts.dir, { recursive: true }));
    const { db, client } = openCompanionDb(join(opts.dir, 'companion.db'));
    this.db = db;
    this.client = client;
    writeJsonFile(join(opts.dir, 'settings-schema.json'), opts.schema);
  }

  close(): void {
    this.client.close();
  }

  // What the owner set on the hub (config.db, read-only, re-read at most every CONFIG_EVERY). A missing file or table
  // reads as the defaults; a read that fails keeps the last one.
  config(): ConfigSnapshot {
    const [at, last] = this.configRead;
    if (Date.now() - at < CONFIG_EVERY) return last;
    const path = join(this.dir, 'config.db');
    let snap = noConfig();
    try {
      if (existsSync(path)) snap = readConfig(path);
    } catch {
      snap = last;
    }
    this.configRead = [Date.now(), snap];
    return snap;
  }

  heartbeat(beat: Heartbeat): void {
    writeJsonFile(join(this.dir, 'heartbeat.json'), {
      name: this.name,
      agent: this.agent,
      at: now(),
      since: this.since,
      ...beat,
    });
  }

  // What the hub shows the owner to link their phone, private to root and the companion; null removes it.
  whatsappLink(link: WhatsappLink | null): void {
    const path = join(this.dir, WHATSAPP_LINK);
    if (link === null) {
      edge.sync(fs.rm(path, { force: true }));
      return;
    }
    writeFileAtomic(path, JSON.stringify({ ...link, at: now() }), { mode: 0o600 });
  }

  // `at`: when it happened, for a step recorded after the fact (default: now).
  event(
    kind: string,
    title: string,
    opts: { task?: string; to?: string; detail?: unknown; ok?: boolean; at?: number } = {},
  ): void {
    const row = {
      at: opts.at ?? now(),
      kind,
      title: title.slice(0, 200),
      task: opts.task ?? null,
      to: opts.to ?? null,
      detail: detailText(opts.detail).slice(0, 4000),
      ok: opts.ok ?? true,
    };
    edge.sync(
      Effect.try({
        try: () => {
          this.db.insert(events).values(row).run();
        },
        catch: failure('event', this.dir),
      }),
    );
  }

  // A message that went to a person or channel (or tried to: ok false): its row in the messages table, which the hub's Sent
  // list and activity feed read. The one record of a message, whatever produced it.
  sent(msg: SentMessage): void {
    const row = {
      at: now(),
      source: msg.source,
      task: msg.task ?? null,
      to: msg.to,
      title: msg.title.slice(0, 200),
      text: (msg.text ?? '').slice(0, MESSAGE_TEXT_MAX),
      files: [...(msg.files ?? [])],
      link: msg.link ?? '',
      ok: msg.ok ?? true,
      channel: msg.channel ?? null,
      ts: msg.ts ?? null,
      thread: msg.thread ?? null,
      why: (msg.why ?? '').slice(0, 300),
    };
    edge.sync(
      Effect.try({
        try: () => {
          this.db.insert(messages).values(row).run();
        },
        catch: failure('message', this.dir),
      }),
    );
  }

  // Deletes the events and messages older than `beforeMs`, except those of a task still running (working, waiting or
  // paused), which its page and its thread read; returns how many rows went. In batches, so a first run over years of rows
  // holds no long write lock.
  prune(beforeMs: number): number {
    const live = "select id from tasks where status in ('working', 'waiting', 'paused')";
    let removed = 0;
    for (const table of ['events', 'messages']) {
      for (;;) {
        const gone = edge.sync(
          Effect.try({
            try: () =>
              this.client
                .query(
                  `delete from ${table} where id in (select id from ${table} where at_ms < ?1 and (task is null or task not in (${live})) limit ${PRUNE_BATCH})`,
                )
                .run(beforeMs).changes,
            catch: failure('prune', this.dir),
          }),
        );
        removed += gone;
        if (gone < PRUNE_BATCH) break;
      }
    }
    return removed;
  }

  // The outbox folders of the tasks and reviews still running (working, waiting or paused).
  runningOutboxes(): Set<string> {
    const rows = edge.sync(
      Effect.try({
        try: () =>
          this.client
            .query("select outbox from tasks where outbox <> '' and status in ('working', 'waiting', 'paused')")
            .all() as { outbox: string }[],
        catch: failure('prune', this.dir),
      }),
    );
    return new Set(rows.map((r) => r.outbox));
  }

  // Where the latest messages of a source (with this title, when given) that went out since `sinceMs` are (newest first): a
  // reply in one of their threads answers it.
  latestSent(source: SentSource, sinceMs: number, limit: number, title?: string): { channel: string; ts: string }[] {
    const rows = edge.sync(
      Effect.try({
        try: () =>
          this.db
            .select({ channel: messages.channel, ts: messages.ts })
            .from(messages)
            .where(
              and(
                eq(messages.source, source),
                eq(messages.ok, true),
                isNotNull(messages.channel),
                isNotNull(messages.ts),
                gte(messages.at, sinceMs),
                title === undefined ? undefined : eq(messages.title, title),
              ),
            )
            .orderBy(desc(messages.at), desc(messages.id))
            .limit(limit)
            .all(),
        catch: failure('message', this.dir),
      }),
    );
    return rows.flatMap((r) => (r.channel && r.ts ? [{ channel: r.channel, ts: r.ts }] : []));
  }

  // The messages that did not go since `sinceMs` and were not made up for (a later one to the same person about the same
  // task went), newest first, each with why: what Needs you and the digest say was not sent.
  failedSent(sinceMs: number): { task: string | null; to: string; title: string; why: string; at: number }[] {
    return edge.sync(
      Effect.try({
        try: () =>
          this.db
            .select({ task: messages.task, to: messages.to, title: messages.title, why: messages.why, at: messages.at })
            .from(messages)
            .where(
              and(
                eq(messages.ok, false),
                gte(messages.at, sinceMs),
                // not made up for: nothing went to the same person about the same thing since
                sql`not exists (select 1 from messages n where n.ok = 1 and n.id > ${messages.id} and n."to" = ${messages.to} and n.task is ${messages.task})`,
              ),
            )
            .orderBy(desc(messages.at), desc(messages.id))
            .all(),
        catch: failure('message', this.dir),
      }),
    );
  }

  // The latest message of a source that went to `to` (a person's name) since `sinceMs`: what a reply to it answers.
  lastSent(source: SentSource, to: string, sinceMs: number): (SentMessage & { at: number }) | undefined {
    const rows = edge.sync(
      Effect.try({
        try: () =>
          this.db
            .select()
            .from(messages)
            .where(
              and(eq(messages.source, source), eq(messages.to, to), eq(messages.ok, true), gte(messages.at, sinceMs)),
            )
            .orderBy(desc(messages.at))
            .limit(1)
            .all(),
        catch: failure('message', this.dir),
      }),
    );
    const row = rows[0];
    if (!row) return undefined;
    return { at: row.at, source, to, title: row.title, text: row.text, task: row.task ?? undefined, link: row.link };
  }

  // Every stored record, as the JSON it was saved as.
  storeAll(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const rows = edge.sync(
      Effect.try({ try: () => this.db.select().from(store).all(), catch: failure('read', this.dir) }),
    );
    for (const r of rows) out[r.key] = r.value;
    return out;
  }

  storePut(values: Readonly<Record<string, unknown>>): void {
    const keys = Object.keys(values);
    if (!keys.length) return;
    const at = now();
    upsert(
      this.db,
      store,
      ['key'],
      keys.map((key) => ({ key, value: values[key], updated: at })),
    );
  }

  storeDelete(keys: readonly string[]): void {
    if (!keys.length) return;
    edge.sync(
      Effect.try({
        try: () => {
          this.db
            .delete(store)
            .where(inArray(store.key, [...keys]))
            .run();
        },
        catch: failure('delete', this.dir),
      }),
    );
  }

  // A one-time migration step's record (idempotent steps: done once, then skipped).
  done(step: string): boolean {
    const rows = edge.sync(
      Effect.try({
        try: () => this.db.select().from(meta).where(eq(meta.key, step)).all(),
        catch: failure('read', this.dir),
      }),
    );
    return rows.length > 0;
  }

  markDone(step: string, value = 'done'): void {
    upsert(this.db, meta, ['key'], [{ key: step, value, at: now() }]);
  }

  // A consistent copy of companion.db while it is in use (VACUUM INTO), readable by its owner only.
  backupTo(path: string): void {
    edge.sync(fs.mkdir(dirname(path), { recursive: true, mode: 0o700 }));
    edge.sync(fs.rm(path, { force: true }));
    this.client.run(`VACUUM INTO '${path.replaceAll("'", "''")}'`);
    edge.sync(fs.chmod(path, 0o600));
  }
}

function detailText(detail: unknown): string {
  if (detail === undefined || detail === null || detail === '') return '';
  if (typeof detail === 'string') return detail;
  if (detail instanceof Error) return detail.message;
  return JSON.stringify(detail);
}

// config.db read-only: the tables an older hub had not made yet read as the defaults.
export const readConfigEffect = (path: string): Effect.Effect<ConfigSnapshot, SqliteError> =>
  Effect.acquireUseRelease(
    Effect.try({ try: () => new Database(path, { readonly: true }), catch: failure('open', path) }),
    (client) =>
      Effect.try({
        try: () => {
          client.run('pragma busy_timeout = 2000');
          const db = drizzle({ client });
          const names = new Set(
            (client.query("select name from sqlite_master where type = 'table'").all() as { name: string }[]).map(
              (r) => r.name,
            ),
          );
          const snap = noConfig();
          // columns by name, never `select *`: a config.db the hub has not migrated yet reads as it is
          if (names.has('notice_prefs')) {
            for (const p of db.select({ kind: noticePrefs.kind, dest: noticePrefs.dest }).from(noticePrefs).all())
              snap.notices[p.kind] = p.dest;
          }
          if (names.has('routing_rules')) {
            snap.rules = db
              .select({
                id: routingRules.id,
                position: routingRules.position,
                enabled: routingRules.enabled,
                match: routingRules.match,
                action: routingRules.action,
                note: routingRules.note,
              })
              .from(routingRules)
              .all();
          }
          if (names.has('instructions')) {
            for (const i of db.select({ scope: instructions.scope, text: instructions.text }).from(instructions).all())
              snap.instructions[i.scope] = i.text;
          }
          return snap;
        },
        catch: failure('read', path),
      }),
    (client) =>
      Effect.sync(() => {
        client.close();
      }),
  );

export function readConfig(path: string): ConfigSnapshot {
  return edge.sync(readConfigEffect(path));
}

// The T3 chats a companion's tasks ran in, from its companion.db (read-only, live); none before it has tasks.
export function companionThreads(path: string): string[] {
  if (!existsSync(path)) return [];
  const client = edge.sync(
    Effect.try({ try: () => new Database(path, { readonly: true }), catch: failure('open', path) }),
  );
  try {
    client.run('pragma busy_timeout = 10000');
    if (!client.query("select 1 from sqlite_master where type = 'table' and name = 'tasks'").get()) return [];
    const v1 = (client.query('pragma table_info(tasks)').all() as { name: string }[]).some((c) => c.name === 'thread');
    if (v1) {
      // a companion.db its companion has not opened since v2
      const rows = client.query("select distinct thread from tasks where thread != '' order by thread").all() as {
        thread: string;
      }[];
      return rows.map((r) => r.thread);
    }
    const rows = client
      .query("select distinct thread_id from tasks where thread_id != '' order by thread_id")
      .all() as { thread_id: string }[];
    return rows.map((r) => r.thread_id);
  } finally {
    client.close();
  }
}
