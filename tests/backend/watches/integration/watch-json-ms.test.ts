// The migration after the watches' columns became ms: the times a watch keeps inside its JSON (its machine's context,
// its PR, its log, its claims', fixes' and sign-ins' contexts) become ms under the same keys, on a database as the last
// release left it, and a second open changes nothing. (The sign-ins' rows are in the connectors' table by the end.)
import { afterAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MIGRATIONS, openDatabase } from '#backend/src/core/database.ts';

const THIS = '20261214000000_watch_json_ms';
const tmp = mkdtempSync(join(tmpdir(), 'watch-json-ms-'));
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const before = join(tmp, 'before');
for (const name of readdirSync(MIGRATIONS.accounts).filter((n) => n < THIS))
  cpSync(join(MIGRATIONS.accounts, name), join(before, name), { recursive: true });

const json = (table: string, column: string, where: string, db: Database): unknown => {
  const row = db.query(`select ${column} as v from ${table} where ${where}`).get() as { v: string };
  return JSON.parse(row.v);
};

test('every watch keeps its times, now in ms, and nothing else changes', () => {
  const path = join(tmp, 'runs.db');
  openDatabase(path, before).close();
  const old = new Database(path, { strict: true });
  old.run(
    'insert into watches (id, repo, number, by, state, context, pr, log, created_ms, updated_ms) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      'w1',
      'o/r',
      1,
      'me',
      'watching',
      JSON.stringify({
        hours: 4,
        releasedAt: 1_800_000_000,
        endsAt: 1_800_014_400.5,
        rollbackAt: 0,
        resumedAt: 1_800_000_100,
      }),
      JSON.stringify({ openedAt: 1_799_990_000, mergedAt: 1_799_999_000, review: 'approved', checks: 'passing' }),
      JSON.stringify([
        { at: 1_800_000_001, by: 'agentlab', what: 'in production' },
        { at: 1_800_000_002, by: 'the agent', what: 'at 1800000003 it opened the fix' },
      ]),
      1_799_990_000_000,
      1_800_000_000_000,
    ],
  );
  old.run(
    'insert into watches (id, repo, number, by, state, context, created_ms, updated_ms) values (?, ?, ?, ?, ?, ?, 1, 1)',
    [
      'w2',
      'o/r',
      2,
      'me',
      'armed',
      JSON.stringify({ hours: 4 }), // a watch not released yet has none of the times
    ],
  );
  old.run("insert into watch_claims (id, watch_id, spec, state, context) values ('w1/c', 'w1', '{}', 'watching', ?)", [
    JSON.stringify({ checkedAt: 1_800_000_050, verdict: 'working' }),
  ]);
  old.run(
    "insert into watch_hits (id, watch_id, title, first_ms, last_ms, fix_state, fix_context) values ('w1/h', 'w1', 't', 5, 6, 'drafting', ?)",
    [JSON.stringify({ releasedAt: 1_800_000_000, why: '' })],
  );
  old.run("insert into watch_signins (server, state, context, updated_ms) values ('errors', 'ok', ?, 7)", [
    JSON.stringify({ expiresAt: 1_800_003_600 }),
  ]);
  old.close();

  // the sign-ins' table is the connectors' by the time the whole history has run (connector_signins)
  const counts = (db: Database) =>
    ['watches', 'watch_claims', 'watch_hits', 'connector_signins'].map(
      (t) => (db.query(`select count(*) as n from ${t}`).get() as { n: number }).n,
    );
  openDatabase(path, MIGRATIONS.accounts).close();
  const now = new Database(path, { readonly: true, strict: true });
  expect(counts(now)).toEqual([2, 1, 1, 1]);
  expect(json('watches', 'context', "id = 'w1'", now)).toEqual({
    hours: 4,
    releasedAt: 1_800_000_000_000,
    endsAt: 1_800_014_400_500,
    rollbackAt: 0,
    resumedAt: 1_800_000_100_000,
  });
  expect(json('watches', 'pr', "id = 'w1'", now)).toEqual({
    openedAt: 1_799_990_000_000,
    mergedAt: 1_799_999_000_000,
    review: 'approved',
    checks: 'passing',
  });
  expect(json('watches', 'log', "id = 'w1'", now)).toEqual([
    { at: 1_800_000_001_000, by: 'agentlab', what: 'in production' },
    { at: 1_800_000_002_000, by: 'the agent', what: 'at 1800000003 it opened the fix' },
  ]);
  expect(json('watches', 'context', "id = 'w2'", now)).toEqual({ hours: 4 });
  expect(json('watch_claims', 'context', "id = 'w1/c'", now)).toEqual({
    checkedAt: 1_800_000_050_000,
    verdict: 'working',
  });
  expect(json('watch_hits', 'fix_context', "id = 'w1/h'", now)).toEqual({ releasedAt: 1_800_000_000_000, why: '' });
  expect(json('connector_signins', 'context', "server = 'errors'", now)).toEqual({ expiresAt: 1_800_003_600_000 });
  now.close();

  // opened again, nothing is converted twice (the migration is recorded as applied)
  openDatabase(path, MIGRATIONS.accounts).close();
  const again = new Database(path, { readonly: true, strict: true });
  expect(json('watches', 'context', "id = 'w1'", again)).toMatchObject({ releasedAt: 1_800_000_000_000 });
  expect(counts(again)).toEqual([2, 1, 1, 1]);
  again.close();
});
