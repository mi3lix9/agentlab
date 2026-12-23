// The board every screen reads is kept until its database changes: the same one while nothing does, a new one after a
// commit of the companion's, after its database was replaced, and none once it is gone.
import { Database } from 'bun:sqlite';
import { beforeAll, expect, test } from 'bun:test';
import { copyFileSync, readdirSync, renameSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { COMPANION } from '#tests/backend/support/hub/fixtures.ts';
import { testHub, type TestHub } from '#tests/backend/support/hub/harness.ts';

let t: TestHub;
let folder = '';
let path = '';
beforeAll(() => {
  t = testHub();
  folder = join(t.root, 'companions', COMPANION);
  path = join(folder, 'companion.db');
});

const board = () => t.hub.companions.db(COMPANION).board(false);
const title = () => board().tasks.find((x) => x.id === 't2')?.title;
const titled = (at: string, to: string) => {
  const db = new Database(at);
  db.run("update tasks set title = ? where id = 't2'", [to]);
  db.close();
};
// the database's files as they are once nothing has written to them for `s` seconds
const quiet = (s: number) => {
  const at = Date.now() / 1000 - s;
  for (const f of readdirSync(folder)) if (/^companion\.db(-wal)?$/.test(f)) utimesSync(join(folder, f), at, at);
};

test('the board is read again only when the database changed', () => {
  board(); // the first look adds SQLite's own files beside it
  quiet(100);
  const first = board();
  expect(board()).toBe(first);

  titled(path, 'Changed');
  expect(title()).toBe('Changed'); // at once, though its files may still be changing
  quiet(50);
  const second = board();
  expect(board()).toBe(second);

  copyFileSync(path, `${path}.new`); // a restored database takes its place
  titled(`${path}.new`, 'Restored');
  renameSync(`${path}.new`, path);
  expect(title()).toBe('Restored');

  rmSync(path);
  expect(board().tasks).toEqual([]);
});
