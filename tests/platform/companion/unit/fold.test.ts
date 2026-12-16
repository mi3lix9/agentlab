// companion.db v2 on what an older companion left (the Python companion's own companion.db, plus a card whose record
// is gone, a decision and settings.json): each task one row, its ledger and decisions in tables of their own, the
// transports' rows kept, a copy kept aside, and a second open changing nothing.
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FOLD_STEP, fold, openCompanionDb } from '#packages/platform/src/companion/index.ts';

const PYTHON = join(import.meta.dir, '../../../backend/support/companion/fixtures/python/companion.db');

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

// A copy of the Python companion.db with the rows this test adds, and settings.json beside it.
function older(): string {
  const dir = mkdtempSync(join(tmpdir(), 'companion-fold-'));
  dirs.push(dir);
  const path = join(dir, 'companion.db');
  cpSync(PYTHON, path);
  const db = new Database(path);
  db.run(
    `insert into tasks values ('C_OLD:1.1', 'Gone', 'task', 'Omar', 'working', '', '', '2026-12-01T10:00:00.000Z', '',
      'T9', 'https://slack/x', 'slack', 1764583200, '', '', '', '', 'colleague', 'working', '', '', '', '', '', '3/5', '')`,
  );
  db.run(
    `insert into items (id, task, seq, kind, state, at, data, updated)
      values ('C_OLD:1.1#1', 'C_OLD:1.1', 1, 'in', 'received', 1764583200.5, '{"text": "hi"}', 1764583201)`,
  );
  db.run(
    `insert into decisions (id, kind, state, at, data) values
      ('item|C_TECH:300.1|1', 'post', 'waiting', 1764583300, '{"title": "Post this?", "task": "C_TECH:300.1", "change": true}'),
      ('ask|C0REQ:7.1', 'request', 'waiting', 1764583400, '{"title": "Omar asks", "task": "nowhere"}')`,
  );
  db.close();
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ mode: 'team', access: ['U1'] }));
  return dir;
}

const all = (client: Database, sql: string): unknown[] => client.query(sql).all();

test('an older companion.db folds into v2 once, keeping every task, item, decision, setting and transport row', () => {
  const dir = older();
  const { client } = openCompanionDb(join(dir, 'companion.db'));
  try {
    expect(
      all(
        client,
        'select id, title, status, phase, thread_id, chat_link, copied_n, copied_total from tasks order by id',
      ),
    ).toEqual([
      // its record is gone: the card stays, never running again
      {
        id: 'C_OLD:1.1',
        title: 'Gone',
        status: 'failed',
        phase: 'failed',
        thread_id: 'T9',
        chat_link: 'https://slack/x',
        copied_n: 3,
        copied_total: 5,
      },
      {
        id: 'C_TECH:300.1',
        title: 'logo',
        status: 'working',
        phase: expect.any(String) as string,
        thread_id: 'T1',
        chat_link: '',
        copied_n: null,
        copied_total: null,
      },
      {
        id: 'D_OWNER:50.1',
        title: 'Alex: invoices',
        status: 'done',
        phase: expect.any(String) as string,
        thread_id: 'T2',
        chat_link: '',
        copied_n: null,
        copied_total: null,
      },
    ]);
    expect(all(client, 'select id from tasks where followed = 0')).toEqual([{ id: 'C_OLD:1.1' }]);
    // the record's own ledger, and the published one of the task whose record is gone
    expect(all(client, 'select task_id, seq, kind, state, at_ms from ledger_items order by task_id, seq')).toEqual([
      { task_id: 'C_OLD:1.1', seq: 1, kind: 'in', state: 'received', at_ms: 1764583200500 },
      { task_id: 'C_TECH:300.1', seq: 1, kind: 'message', state: 'received', at_ms: expect.any(Number) as number },
    ]);
    expect(all(client, 'select id, task_id, title, change, at_ms from decisions order by id')).toEqual([
      { id: 'ask|C0REQ:7.1', task_id: null, title: 'Omar asks', change: 0, at_ms: 1764583400000 },
      { id: 'item|C_TECH:300.1|1', task_id: 'C_TECH:300.1', title: 'Post this?', change: 1, at_ms: 1764583300000 },
    ]);
    expect(all(client, 'select key, value, version from settings order by key')).toEqual([
      { key: 'access', value: '["U1"]', version: 1 },
      { key: 'mode', value: '"team"', version: 1 },
    ]);
    expect(all(client, 'select key from store order by key')).toEqual(
      ['drafts', 'polls', 'refused', 'review_batch', 'review_queue', 'tg:meta', 'wa:meta', 'wa:sent'].map((key) => ({
        key,
      })),
    );
    for (const gone of ['tasks_v1', 'items_v1', 'decisions_v1', 'items'])
      expect(all(client, `select name from sqlite_master where name = '${gone}'`)).toEqual([]);
    expect(existsSync(join(dir, '.pre-ts', '0000_baseline', 'companion.db'))).toBe(true);
    expect(fold(client, dir)).toBeNull(); // recorded: never again
  } finally {
    client.close();
  }
  const again = openCompanionDb(join(dir, 'companion.db'));
  try {
    expect(all(again.client, 'select count(*) n from tasks')).toEqual([{ n: 3 }]);
    expect(all(again.client, 'select count(*) n from ledger_items')).toEqual([{ n: 2 }]);
    expect(all(again.client, `select key from meta where key = '${FOLD_STEP}'`)).toHaveLength(1);
  } finally {
    again.client.close();
  }
});

test('a fold that would lose a row changes nothing', () => {
  const dir = older();
  const path = join(dir, 'companion.db');
  const db = new Database(path);
  // a ledger item whose record holds it twice under one id: the move cannot keep both
  const record = db.query("select value from store where key = 'task:C_TECH:300.1'").get() as { value: string };
  const task = JSON.parse(record.value) as { items: unknown[] };
  task.items.push(task.items[0]);
  db.query("update store set value = ? where key = 'task:C_TECH:300.1'").run(JSON.stringify(task));
  db.close();
  expect(() => openCompanionDb(path)).toThrow();
  const after = new Database(path, { readonly: true });
  try {
    expect(all(after, "select count(*) n from store where key like 'task:%'")).toEqual([{ n: 2 }]);
    expect(all(after, "select name from sqlite_master where name = 'tasks_v1'")).toHaveLength(1);
    expect(all(after, `select key from meta where key = '${FOLD_STEP}'`)).toEqual([]);
  } finally {
    after.close();
  }
});
