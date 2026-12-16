// runs.db's v2 migration on a database as the Accounts app left it before: grants, starts and bridged_threads become
// chats, runs keep their rows with times in ms and why they ended, effects keep theirs; a copy is kept first, once.
import { afterAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { cpSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Stage } from '@agentlab/core/docket-model';
import { chats, effects, runs } from '#tests/support/accounts/tables.ts';
import { dispatch, savedAt } from '#tests/support/accounts/world.ts';
import { MIGRATIONS, openDatabase } from '#backend/src/core/database.ts';

const V2 = '20261208121102_runs_v2';
const tmp = mkdtempSync(join(tmpdir(), 'runs-v2-'));
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

// the migrations before v2, as the last release shipped them
const before = join(tmp, 'before');
for (const name of readdirSync(MIGRATIONS.accounts).filter((n) => n < V2))
  cpSync(join(MIGRATIONS.accounts, name), join(before, name), { recursive: true });

const facts = (ended: string) => JSON.stringify({ ended });

function oldDb(path: string): void {
  openDatabase(path, before).close();
  const db = new Database(path, { strict: true });
  db.run(`insert into mentions (mention_id, issue, root, companion, thread, state, at)
    values ('m1', 'i1', 'c1', 'p-sage', 't-mention', 'answered', 5)`);
  db.run(`insert into grants values ('t-mention', 'p-sage', 5), ('t-bot', 'p-leafy', 3), ('t-old', 'p-leafy', 1.5)`);
  db.run(`insert into bridged_threads values ('t-bot', 'leafy', 2), ('t-plain', 'stray', 4)`);
  db.run(`insert into starts values ('leafy/r1', 't-bot', 2), ('stray/r2', 't-plain', 4), ('gone/r3', 't-lost', 6)`);
  const run = db.query('insert into runs values (?, ?, ?, ?, ?, ?)');
  const asked = (runId: string) => JSON.stringify(dispatch({ runId }));
  const saved = (stage: Stage) => JSON.stringify(savedAt(stage));
  run.run('going', asked('going'), saved('working'), facts(''), 'working', 10.25);
  run.run('stopped', asked('stopped'), saved('stopped'), facts('stopped by owner@example.com'), 'stopped', 11);
  run.run('declined', asked('declined'), saved('stopped'), facts('plan declined'), 'stopped', 12);
  run.run('failed', asked('failed'), saved('failed'), facts('T3 is gone'), 'failed', 13);
  const effect = db.query('insert into effects (run_id, key, lane, effect, state, at) values (?, ?, ?, ?, ?, ?)');
  effect.run('going', 'k1', 't3', '{"effect":"nudge"}', 'pending', 10);
  effect.run('nobody', 'k2', 't3', '{"effect":"nudge"}', 'pending', 10); // its run is gone
  db.close();
}

describe('runs.db v2', () => {
  test('keeps every chat, run and effect, in their new shape, after a kept copy; a second start changes nothing', () => {
    const dir = join(tmp, 'state');
    const path = join(dir, 'runs.db');
    oldDb(path);
    const first = openDatabase(path, MIGRATIONS.accounts, 1_000);
    const rows = (db: typeof first.db) => ({
      chats: db
        .select()
        .from(chats)
        .orderBy(chats.threadId)
        .all()
        .map((c) => [c.threadId, c.purpose, c.mentionId, c.companionId, c.personaId, c.requestId, c.createdMs]),
      runs: db
        .select()
        .from(runs)
        .orderBy(runs.runId)
        .all()
        .map((r) => [r.runId, r.stage, r.updatedMs]),
      effects: db
        .select()
        .from(effects)
        .all()
        .map((e) => [e.runId, e.key, e.atMs]),
    });
    const got = rows(first.db);
    expect(got).toEqual({
      chats: [
        ['t-bot', 'bridge', null, 'leafy', 'p-leafy', 'leafy/r1', 2000],
        ['t-lost', 'bridge', null, null, null, 'gone/r3', 6000],
        ['t-mention', 'mention', 'm1', null, 'p-sage', null, 5000],
        ['t-old', 'bridge', null, null, 'p-leafy', null, 1500],
        ['t-plain', 'bridge', null, 'stray', null, 'stray/r2', 4000],
      ],
      runs: [
        ['declined', 'stopped', 12_000],
        ['failed', 'failed', 13_000],
        ['going', 'working', 10_250],
        ['stopped', 'stopped', 11_000],
      ],
      effects: [['going', 'k1', 10_000]], // seconds became ms
    });
    first.close();
    const copy = join(dir, 'backups', 'runs-1000.db');
    expect(statSync(copy).mode & 0o777).toBe(0o600);
    const kept = new Database(copy, { readonly: true });
    expect(kept.query('select count(*) as n from grants').get()).toEqual({ n: 3 });
    kept.close();

    const again = openDatabase(path, MIGRATIONS.accounts, 2_000);
    expect(rows(again.db)).toEqual(got);
    again.close();
    expect(readdirSync(join(dir, 'backups'))).toEqual(['runs-1000.db']);
  });

  test('a new database gets the v2 tables and no copy', () => {
    const dir = join(tmp, 'fresh');
    const fresh = openDatabase(join(dir, 'runs.db'), MIGRATIONS.accounts, 1_000);
    expect(fresh.db.select().from(chats).all()).toEqual([]);
    fresh.close();
    expect(readdirSync(dir).includes('backups')).toBe(false);
  });
});
