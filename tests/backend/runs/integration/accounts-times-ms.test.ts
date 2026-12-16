// runs.db's times-in-ms migration on a database as the last release left it: a run's `limitHeld` (seconds) is
// `limitHeldMs` and a mention's context `started` (seconds) is `startedMs`; nothing else changes, a second start changes
// nothing.
import { afterAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MIGRATIONS, openDatabase } from '#backend/src/core/database.ts';

const THIS = '20261214100000_accounts_times_ms';
const tmp = mkdtempSync(join(tmpdir(), 'accounts-times-ms-'));
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const before = join(tmp, 'before');
for (const name of readdirSync(MIGRATIONS.accounts).filter((n) => n < THIS))
  cpSync(join(MIGRATIONS.accounts, name), join(before, name), { recursive: true });

function oldDb(path: string): void {
  openDatabase(path, before).close();
  const db = new Database(path, { strict: true });
  const run = db.query(
    `insert into runs (run_id, dispatch, saved, facts, updated_ms) values (?, '{}', '{"stage":"working"}', ?, 1)`,
  );
  run.run('held', JSON.stringify({ limitHeld: 90.5, activeMs: 5, note: 'kept' }));
  run.run('none', JSON.stringify({ limitHeld: 0 }));
  run.run('fresh', JSON.stringify({ note: 'no key' }));
  const mention = db.query(
    `insert into mentions (mention_id, issue, root, companion, thread, state, context, at_ms) values (?, 'i', 'r', 'c', 't', 'started', ?, 1)`,
  );
  mention.run('m-started', JSON.stringify({ thread: 't', started: 1_700_000_000.25, reply: '', why: '' }));
  mention.run('m-null', null);
  db.close();
}

const read = (path: string) => {
  const db = new Database(path, { readonly: true });
  const facts = db.query('select run_id, facts from runs order by run_id').all() as { run_id: string; facts: string }[];
  const mentions = db.query('select mention_id, context from mentions order by mention_id').all() as {
    mention_id: string;
    context: string | null;
  }[];
  db.close();
  return {
    runs: facts.map((r): [string, unknown] => [r.run_id, JSON.parse(r.facts) as unknown]),
    mentions: mentions.map((m): [string, unknown] => [
      m.mention_id,
      m.context === null ? null : (JSON.parse(m.context) as unknown),
    ]),
  };
};

describe('runs.db times in ms', () => {
  test('the seconds inside runs and mentions become ms under their new keys; a second start changes nothing', () => {
    const path = join(tmp, 'state', 'runs.db');
    oldDb(path);
    openDatabase(path, MIGRATIONS.accounts, 1_000).close();
    const got = read(path);
    expect(got).toEqual({
      runs: [
        ['fresh', { note: 'no key' }],
        ['held', { limitHeldMs: 90_500, activeMs: 5, note: 'kept' }],
        ['none', { limitHeldMs: 0 }],
      ],
      mentions: [
        ['m-null', null],
        ['m-started', { thread: 't', startedMs: 1_700_000_000_250, reply: '', why: '' }],
      ],
    });
    openDatabase(path, MIGRATIONS.accounts, 2_000).close();
    expect(read(path)).toEqual(got);
  });
});
