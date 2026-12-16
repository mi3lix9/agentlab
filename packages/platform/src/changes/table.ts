// A service's changes feed, its owner's side. The service's database has a `changes` table
// (seq integer primary key autoincrement, topic text not null, id text not null, at_ms integer not null), and triggers
// made here from a list of watched tables write a row there in the same statement, so in the same transaction, as
// every change people see. Nothing else decides what changed: the triggers are the one rule. The feed serves what was
// written after a seq, and a live stream of new rows once they are committed.
import type { Database } from 'bun:sqlite';
import { Context, Effect, Layer, PubSub, type Scope } from 'effect';
import type { Change, ChangeEvent, Changes } from '@agentlab/core/changes';
import { after as later, type Timer } from '../io/time.ts';

export const TABLE = 'changes';
export const KEEP = 10_000; // rows kept: a reader further behind refetches everything it shows (a reset)
const TRIM_EVERY = 1000; // the oldest rows past KEEP go each time this many more are written
const PREFIX = 'changes_'; // every trigger the feed makes, so it can drop them all
const NOW_MS = "cast(unixepoch('subsec') * 1000 as integer)";
const IN_TRANSACTION_RETRY_MS = 10; // a transaction held open across an await: its rows are looked at again this soon

// A table whose rows people see: each insert, delete and change of a column not ignored is a change of `topic`, about
// the thing `id` names (SQL over the row, which is `new` or `old`).
export interface Watch {
  table: string;
  topic: string;
  id: (row: 'new' | 'old') => string;
  ignore?: readonly string[]; // columns whose change alone is none people see (a sync's stamp)
}

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;

function columns(sqlite: Database, table: string): string[] {
  return (sqlite.query(`pragma table_info(${quoted(table)})`).all() as { name: string }[]).map((c) => c.name);
}

function triggersOf(sqlite: Database, w: Watch, n: number): string[] {
  const shown = columns(sqlite, w.table).filter((c) => !w.ignore?.includes(c));
  if (!shown.length) throw new Error(`the changes feed watches ${w.table}, which has no columns to watch`);
  const name = (kind: string) => quoted(`${PREFIX}${w.table}_${kind}_${n}`);
  // '' when the id's row is gone (a reaction's comment deleted in the same transaction): the row is still written
  const id = (row: 'new' | 'old') => `coalesce(${w.id(row)}, '')`;
  const write = (row: 'new' | 'old') =>
    `insert into ${TABLE} (topic, id, at_ms) values (${literal(w.topic)}, ${id(row)}, ${NOW_MS});`;
  const differs = `(${shown.map((c) => `old.${quoted(c)}`).join(', ')}) is not (${shown.map((c) => `new.${quoted(c)}`).join(', ')})`;
  const table = quoted(w.table);
  return [
    `create trigger ${name('insert')} after insert on ${table} begin ${write('new')} end`,
    `create trigger ${name('delete')} after delete on ${table} begin ${write('old')} end`,
    // a row that moved (an issue to another board) changed both things
    `create trigger ${name('update')} after update on ${table} when ${differs} begin ${write('new')}
      insert into ${TABLE} (topic, id, at_ms) select ${literal(w.topic)}, ${id('old')}, ${NOW_MS}
        where ${id('old')} is not ${id('new')}; end`,
  ];
}

// Drops the feed's triggers: before a migration rebuilds or alters a watched table.
export function unwatch(sqlite: Database): void {
  const made = sqlite
    .query("select name from sqlite_master where type = 'trigger' and name like ? escape '\\'")
    .all(`${PREFIX.replaceAll('_', '\\_')}%`) as { name: string }[];
  for (const { name } of made) sqlite.run(`drop trigger ${quoted(name)}`);
}

// Makes the triggers for `watches` (and the one that trims the table), replacing any the feed made before: after the
// service's migrations, at each start, so a new column is watched without a migration of its own.
export function watch(sqlite: Database, watches: readonly Watch[]): void {
  sqlite.transaction(() => {
    unwatch(sqlite);
    watches.forEach((w, n) => {
      for (const sql of triggersOf(sqlite, w, n)) sqlite.run(sql);
    });
    sqlite.run(
      `create trigger ${quoted(`${PREFIX}trim`)} after insert on ${TABLE} when new.seq % ${TRIM_EVERY} = 0
        begin delete from ${TABLE} where seq <= new.seq - ${KEEP}; end`,
    );
  })();
}

// A change no watched row shows (a job retried, a queued run that turned stuck with time alone).
export function record(sqlite: Database, topic: string, id: string): void {
  sqlite.query(`insert into ${TABLE} (topic, id, at_ms) values (?, ?, ${NOW_MS})`).run(topic, id);
}

export interface Backlog {
  seq: number; // the newest seq it covers
  events: ChangeEvent[];
  reset: boolean; // further behind than the feed keeps (or ahead of it: another database): refetch everything
}

export interface FeedApi {
  readonly seq: Effect.Effect<number>; // the newest committed change's
  since(after: number): Effect.Effect<Changes>; // each topic and id once
  backlog(after: number): Effect.Effect<Backlog>; // every row, for a stream to send before the live ones
  // the rows committed from now on, in seq order
  readonly subscribe: Effect.Effect<PubSub.Subscription<ChangeEvent>, never, Scope.Scope>;
  close(): void;
}

// The feed as a service: opened over the service's database, closed with the layer's scope.
export class ChangesFeed extends Context.Service<ChangesFeed, FeedApi>()('agentlab/changes/ChangesFeed') {
  static layer(sqlite: Database): Layer.Layer<ChangesFeed> {
    const opened = Effect.acquireRelease(
      Effect.sync(() => openFeed(sqlite)),
      (feed) =>
        Effect.sync(() => {
          feed.close();
        }),
    );
    return Layer.effect(ChangesFeed, opened);
  }
}

interface Row {
  seq: number;
  topic: string;
  id: string;
  at_ms: number;
}

const eventOf = (r: Row): ChangeEvent => ({ seq: r.seq, topic: r.topic, id: r.id, at: r.at_ms });

// The feed over `sqlite`, which must have the changes table. It hooks the connection's inserts, so its rows reach the
// stream as soon as their transaction commits, with no look at the table in between.
export function openFeed(sqlite: Database): FeedApi {
  const pubsub = Effect.runSync(PubSub.unbounded<ChangeEvent>());
  const newest = sqlite.query(`select seq from sqlite_sequence where name = '${TABLE}'`);
  const oldest = sqlite.query(`select min(seq) as seq from ${TABLE}`);
  const rows = sqlite.query(`select seq, topic, id, at_ms from ${TABLE} where seq > ? and seq <= ? order by seq`);
  const after = sqlite.query(`select seq, topic, id, at_ms from ${TABLE} where seq > ? order by seq`);
  const top = () => (newest.get() as { seq: number } | null)?.seq ?? 0;
  let published = top();
  // rows a transaction still holds open may be rolled back, and their seqs written again: never read past `published`
  const committed = () => (sqlite.inTransaction ? published : top());

  let flushing: Timer | null = null;
  const flush = (): void => {
    flushing = null;
    if (sqlite.inTransaction) {
      flushing = later(IN_TRANSACTION_RETRY_MS, flush);
      return;
    }
    const fresh = (after.all(published) as Row[]).map(eventOf);
    if (!fresh.length) return;
    published = fresh.at(-1)?.seq ?? published;
    Effect.runSync(PubSub.publishAll(pubsub, fresh));
  };
  sqlite.onInsert = (_db, table) => {
    if (table === TABLE && !flushing) flushing = later(0, flush); // after the statement, and its transaction
  };

  const window = (from: number) => {
    const seq = committed();
    const first = (oldest.get() as { seq: number | null } | null)?.seq ?? null;
    const reset = from > seq || (from < seq && (first === null || from < first - 1));
    return { seq, reset };
  };

  return {
    seq: Effect.sync(committed),
    since: (from) =>
      Effect.sync(() => {
        const { seq, reset } = window(from);
        if (reset) return { seq, items: [], reset };
        const seen = new Set<string>();
        const items: Change[] = [];
        for (const r of rows.all(from, seq) as Row[]) {
          const key = `${r.topic}\u0000${r.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          items.push({ topic: r.topic, id: r.id });
        }
        return { seq, items, reset };
      }),
    backlog: (from) =>
      Effect.sync(() => {
        const { seq, reset } = window(from);
        return { seq, reset, events: reset ? [] : (rows.all(from, seq) as Row[]).map(eventOf) };
      }),
    subscribe: PubSub.subscribe(pubsub),
    close: () => {
      sqlite.onInsert = null;
      flushing?.cancel();
      Effect.runSync(PubSub.shutdown(pubsub));
    },
  };
}
