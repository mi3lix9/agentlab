// Tests only: a docket.db shaped as the Python Docket made it.
import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// Its board tables, and the grants table when withGrants (one grant per chat, a cleared one, one with no time).
export function pythonDocketDb(path: string, withGrants = true): void {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.run('create table issues (id text primary key, data text)');
  db.run('create table if not exists meta (key text primary key, value text)');
  db.run("insert into issues values ('AGE-1', '{}')");
  if (withGrants) {
    db.run('create table if not exists grants (thread text primary key, companion text not null, at real)');
    db.run(
      "insert into grants values ('t-maya', 'p1', 1700000000.5), ('t-old', '', 1700000001), ('t-null', 'p2', null)",
    );
  }
  db.close();
}
