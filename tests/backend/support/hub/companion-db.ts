// Databases for the hub's tests and throwaway instance, made as their owners make them: a companion.db with the Python
// companion's schema.
import { Database } from 'bun:sqlite';
import { openCompanionDb } from '@agentlab/platform/companion';
import { drizzle, type SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { schema } from '#backend/src/features/tasks/index.ts';

const { ledgerItems, tasks, thread } = schema;

// An open database and its Drizzle handle; close() when done.
export interface Opened {
  db: SQLiteBunDatabase;
  close: () => void;
}

// A companion.db as the companion makes it (migrated, nothing to fold).
export function emptyCompanionDb(path: string): Opened {
  mkdirSync(dirname(path), { recursive: true });
  const { client } = openCompanionDb(path);
  return {
    db: drizzle({ client }),
    close: () => {
      client.close();
    },
  };
}

// `n` done tasks newer than `now` in a companion.db, each with ten ledger items and ten thread lines of a long
// message; their ids, newest first.
export function addBusyTasks(path: string, n: number, now: number, iso: (at: number) => string): string[] {
  const said = 'A long message about the release, the incident and what comes next. '.repeat(6);
  const ids = Array.from({ length: n }, (_, i) => `C0BUSY:${i}.5`);
  const client = new Database(path);
  const db = drizzle({ client });
  try {
    db.transaction((tx) => {
      ids.forEach((id, i) => {
        tx.insert(tasks)
          .values({
            id,
            title: id,
            kind: 'task',
            status: 'done',
            party: 'owner',
            phase: 'answered',
            updatedMs: now * 1000,
            createdMs: Date.parse(iso(now + 1000 - i)),
          })
          .run();
        for (let s = 1; s <= 10; s++) {
          tx.insert(ledgerItems)
            .values({
              id: `${id}#${s}`,
              taskId: id,
              seq: s,
              kind: 'in',
              state: 'received',
              atMs: (now + s) * 1000,
              updatedMs: (now + s) * 1000,
              text: said,
            })
            .run();
        }
        for (let s = 0; s < 10; s++) {
          tx.insert(thread)
            .values({ id: `${id}|${s}`, task: id, at: (now + s) * 1000, text: said })
            .run();
        }
      });
    });
  } finally {
    client.close();
  }
  return ids;
}

// Every row a query answers, as arrays of values, read-only: what a test reads back from a database the hub wrote.
export function rowsOf(path: string, query: string): unknown[][] {
  const client = new Database(path, { readonly: true });
  try {
    return client.query(query).values();
  } finally {
    client.close();
  }
}

// A companion.db from a bot older than the hub's tables: one task, in a table with five of its columns.
export function olderCompanionDb(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const client = new Database(path, { create: true });
  client.run('create table tasks (id text primary key, title text, status text, started text, updated real)');
  client.run("insert into tasks (id, title, status, started) values ('t1', 'An old task', 'done', '2026-01-01')");
  client.close();
}
