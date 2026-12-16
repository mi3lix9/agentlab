// Small SQLite databases for the backups' tests: made, written to mid-transaction and read back.
import { Database } from 'bun:sqlite';

// The values of one column of a table.
export function columnValues(path: string, table: string, column: string): unknown[] {
  const db = new Database(path, { readonly: true });
  try {
    return db
      .query(`SELECT "${column}" AS v FROM "${table}"`)
      .all()
      .map((row) => (row as { v: unknown }).v);
  } finally {
    db.close();
  }
}

// A small database with one table of integers.
export function makeDatabase(path: string, table: string, values: number[]): void {
  const db = new Database(path, { create: true });
  try {
    db.run(`CREATE TABLE "${table}" (x INTEGER)`);
    const insert = db.prepare(`INSERT INTO "${table}" (x) VALUES (?)`);
    for (const v of values) insert.run(v);
  } finally {
    db.close();
  }
}

// A writer that switched such a database to WAL and added `value`, still only in the WAL; -> its close.
export function walWriter(path: string, table: string, value: number): () => void {
  const db = new Database(path);
  db.run('PRAGMA journal_mode = WAL');
  db.run('PRAGMA wal_autocheckpoint = 0');
  db.run(`INSERT INTO "${table}" (x) VALUES (?)`, [value]);
  return () => {
    db.close();
  };
}

// A writer mid-transaction on such a database, holding its lock; -> what rolls it back and lets go.
export function holdLock(path: string, table: string): () => void {
  const db = new Database(path);
  db.run('BEGIN EXCLUSIVE');
  db.run(`INSERT INTO "${table}" (x) VALUES (2)`);
  return () => {
    db.run('ROLLBACK');
    db.close();
  };
}
