// The one way every target opens its database: migrations applied, a kept copy first when one is pending, and the
// target's own steps around them.
import { afterAll, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database, MIGRATIONS, openDatabase, orphans } from '#backend/src/core/database.ts';

const dir = mkdtempSync(join(tmpdir(), 'database-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

test('every target has its migrations folder', () => {
  for (const folder of Object.values(MIGRATIONS)) expect(readdirSync(folder).length).toBeGreaterThan(0);
});

test('a new database is migrated, and the hooks run around the migrations', () => {
  const seen: string[] = [];
  const { db, close } = openDatabase(join(dir, 'hub.db'), MIGRATIONS.hub, 1, {
    before: () => seen.push('before'),
    after: (_sqlite, pending) => seen.push(`after ${String(pending)}`),
  });
  expect(seen).toEqual(['before', 'after true']);
  expect(db.$client.query("select name from sqlite_master where name = 'display'").all()).toHaveLength(1);
  close();
  seen.length = 0;
  openDatabase(join(dir, 'hub.db'), MIGRATIONS.hub, 2, { after: (_s, pending) => seen.push(String(pending)) }).close();
  expect(seen).toEqual(['false']);
});

test('a database made in memory has no orphans, and is the service the features ask for', async () => {
  const { db, close } = openDatabase('', MIGRATIONS.channels);
  expect(orphans(db)).toEqual([]);
  const got = await Effect.runPromise(Database.pipe(Effect.provide(Database.layer(db))));
  expect(got).toBe(db);
  close();
});
