// 0012_messages: the messages table appears with what the older events already hold (sent and files events, a vacation
// reply, the team watch's reminders, the digests), a copy of the database is kept first, and a second start changes
// nothing. CompanionStore.sent writes a message and its line in the activity feed.
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import { COLUMNS_STEP, POLLS_PULLS_STEP } from '#packages/platform/src/companion/columns.ts';
import { FOLD_STEP } from '#packages/platform/src/companion/fold.ts';
import { COMPANION_MIGRATIONS } from '#packages/platform/src/companion/migrations.ts';
import { CompanionStore, openCompanionDb } from '#packages/platform/src/companion/store.ts';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const folder = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'companion-messages-'));
  dirs.push(dir);
  return dir;
};

const read = (path: string, sql: string): Record<string, unknown>[] => {
  const client = new Database(path, { readonly: true });
  try {
    return client.query(sql).all() as Record<string, unknown>[];
  } finally {
    client.close();
  }
};

const MESSAGES = 'select at_ms, source, task, "to", title, text, ok from messages order by at_ms, id';

// a companion.db as the migration before `until` left it, holding these events: [at_ms, kind, title, task, to, detail, ok]
function before(
  path: string,
  events: [number, string, string, string | null, string | null, string, number][],
  until = '0012_messages',
): void {
  const client = new Database(path, { create: true });
  client.run('pragma foreign_keys = on');
  migrate(
    drizzle({ client }),
    COMPANION_MIGRATIONS.slice(
      0,
      COMPANION_MIGRATIONS.findIndex((m) => m.name === until),
    ),
  );
  const meta = client.query('insert into meta (key, value, at_ms) values (?, ?, ?)');
  for (const step of [FOLD_STEP, COLUMNS_STEP, POLLS_PULLS_STEP]) meta.run(step, '{}', 1000);
  const add = client.query(
    'insert into events (at_ms, kind, title, task, "to", detail, ok) values (?, ?, ?, ?, ?, ?, ?)',
  );
  for (const e of events) add.run(...e);
  client.close();
}

test('the older sent events, replies, reminders and digests become messages once, and nothing else does', () => {
  const dir = folder();
  const path = join(dir, 'companion.db');
  before(path, [
    [1000, 'sent', 'Message to Sara', 't1', 'Sara', 'Here is the summary', 1],
    [2000, 'sent', 'Message to Alex', 't2', 'Alex', 'framed reply', 1], // the vacation reply's own sent event...
    [2010, 'vacation_sent', 'Replied to Alex', 't2', 'Alex', 'Back on Monday', 1], // ...and its vacation event
    [2500, 'vacation_sent', 'Replied to Bo', 't3', 'Bo', 'A reply with no sent event', 1],
    [3000, 'sent', 'Message sent to Ali by DM', 't4', 'Ali by DM', 'Hi Ali', 1],
    [3100, 'sent', 'Product update posted to #news', null, '#news', 'revision 2', 1],
    [3200, 'sent', 'Review of example/app#1: clean', 't5', 'example/app#1', '', 1],
    [3300, 'sent', 'Review result for app#1', null, 'Omar', 'Slack refused the DM', 0],
    [3400, 'sent', 'Test message on Slack', null, 'you', '', 1],
    [3500, 'sent', 'Slack login to Eli (private DM)', 't6', 'Eli', 'username eli; password not logged', 1],
    [4000, 'files', 'Shared the report', 't7', 'Sara', 'report.pdf', 1],
    [5000, 'vacation_team_nudged', 'Reminded Ali', 't8', 'Ali', JSON.stringify({ text: 'PR waits', keys: ['a'] }), 1],
    [6000, 'vacation_digest', 'While you were away', null, null, 'Sam merged #12', 1],
    [7000, 'received', 'Sara wrote', 't1', null, 'not a sent message', 1],
    [7100, 'vacation_team_note', 'A note from you', null, null, '{}', 1],
  ]);

  openCompanionDb(path).client.close();
  const rows = read(path, MESSAGES);
  expect(rows.map((r) => [r['at_ms'], r['source'], r['to'], r['text']])).toEqual([
    [1000, 'message', 'Sara', 'Here is the summary'],
    [2000, 'vacation', 'Alex', 'framed reply'], // once: its vacation_sent event is not a second message
    [2500, 'vacation', 'Bo', 'A reply with no sent event'],
    [3000, 'post', 'Ali by DM', 'Hi Ali'],
    [3100, 'post', '#news', 'revision 2'],
    [3200, 'review', 'example/app#1', ''],
    [3300, 'review', 'Omar', 'Slack refused the DM'],
    [3400, 'notice', 'you', ''],
    [3500, 'login', 'Eli', 'username eli; password not logged'],
    [4000, 'message', 'Sara', 'report.pdf'],
    [5000, 'reminder', 'Ali', 'PR waits'],
    [6000, 'digest', 'you', 'Sam merged #12'],
  ]);
  expect(rows.find((r) => r['at_ms'] === 3300)?.['ok']).toBe(0);
  expect(rows.find((r) => r['at_ms'] === 5000)).toMatchObject({ task: 't8', title: 'Reminded Ali' });
  expect(read(path, 'select count(*) as n from events')).toEqual([{ n: 15 }]); // the events stay as they were
  expect(existsSync(join(dir, '.pre-ts', '0012_messages', 'companion.db'))).toBe(true);

  openCompanionDb(path).client.close(); // a second start: no second backfill
  expect(read(path, MESSAGES)).toEqual(rows);
  expect(read(path, 'select count(*) as n from __drizzle_migrations')).toEqual([{ n: COMPANION_MIGRATIONS.length }]);
});

test('a new database gets the table empty', () => {
  const dir = folder();
  openCompanionDb(join(dir, 'companion.db')).client.close();
  expect(read(join(dir, 'companion.db'), 'select count(*) as n from messages')).toEqual([{ n: 0 }]);
});

test('sent writes the message with its files, link and where it landed, and no event of its own', () => {
  const dir = folder();
  const store = new CompanionStore({ name: 't', agent: 'agent', dir, schema: [] });
  store.sent({
    source: 'reminder',
    task: 'k1',
    to: 'Ali',
    title: 'Reminded Ali',
    text: 'PR waits',
    files: ['a.pdf'],
    link: 'https://example.com/p1',
    channel: 'D1',
    ts: '10.1',
    thread: '10.0',
  });
  store.sent({ source: 'post', to: '#news', title: 'Posted', ok: false, why: 'not_in_channel' });
  store.close();
  const path = join(dir, 'companion.db');
  const cols = 'source, task, "to", title, text, files, link, ok, channel, ts, thread, why';
  expect(read(path, `select ${cols} from messages order by id`)).toEqual([
    {
      source: 'reminder',
      task: 'k1',
      to: 'Ali',
      title: 'Reminded Ali',
      text: 'PR waits',
      files: '["a.pdf"]',
      link: 'https://example.com/p1',
      ok: 1,
      channel: 'D1',
      ts: '10.1',
      thread: '10.0',
      why: '',
    },
    {
      source: 'post',
      task: null,
      to: '#news',
      title: 'Posted',
      text: '',
      files: '[]',
      link: '',
      ok: 0,
      channel: null,
      ts: null,
      thread: null,
      why: 'not_in_channel',
    },
  ]);
  expect(read(path, "select count(*) as n from events where kind = 'sent'")).toEqual([{ n: 0 }]); // Sent is the table
});

test('lastSent is the latest message that went to that person since the cut-off, and a refused one is not', () => {
  const store = new CompanionStore({ name: 't', agent: 'agent', dir: folder(), schema: [] });
  try {
    const at = Date.now();
    store.sent({ source: 'reminder', task: 'k1', to: 'Ali', title: 'First', text: 'one' });
    store.sent({
      source: 'reminder',
      task: 'k2',
      to: 'Ali',
      title: 'Second',
      text: 'two',
      link: 'https://example.com/2',
    });
    store.sent({ source: 'reminder', task: 'k3', to: 'Ali', title: 'Refused', text: 'three', ok: false });
    store.sent({ source: 'reminder', task: 'k4', to: 'Bo', title: 'Bo', text: 'four' });
    store.sent({ source: 'digest', to: 'Ali', title: 'Digest', text: 'five' });
    expect(store.lastSent('reminder', 'Ali', at - 1000)).toMatchObject({
      title: 'Second',
      text: 'two',
      task: 'k2',
      link: 'https://example.com/2',
    });
    expect(store.lastSent('reminder', 'Bo', at - 1000)?.task).toBe('k4');
    expect(store.lastSent('reminder', 'Cy', at - 1000)).toBeUndefined();
    expect(store.lastSent('reminder', 'Ali', Date.now() + 1000)).toBeUndefined(); // all older than the cut-off
  } finally {
    store.close();
  }
});

test('latestSent lists where the latest messages of a source landed, newest first, and failedSent the refused ones', () => {
  const store = new CompanionStore({ name: 't', agent: 'agent', dir: folder(), schema: [] });
  try {
    const since = Date.now() - 1000;
    const digest = (title: string, channel: string | undefined, ts: string | undefined, ok = true): void => {
      store.sent({
        source: 'digest',
        to: 'you',
        title,
        ...(channel ? { channel } : {}),
        ...(ts ? { ts } : {}),
        ok,
      });
    };
    digest('Daily', 'D1', '1.1');
    digest('Daily', 'D1', '2.2');
    digest('Other', 'D1', '3.3');
    digest('Daily', 'D1', '4.4', false); // refused: nothing landed
    digest('Daily', undefined, undefined); // no place recorded
    store.sent({
      source: 'reminder',
      to: 'Ali',
      title: 'Reminded Ali',
      task: 'k1',
      ok: false,
      why: 'channel_not_found',
    });
    expect(store.latestSent('digest', since, 10, 'Daily')).toEqual([
      { channel: 'D1', ts: '2.2' },
      { channel: 'D1', ts: '1.1' },
    ]);
    expect(store.latestSent('digest', since, 1)).toEqual([{ channel: 'D1', ts: '3.3' }]);
    // the refused digest was made up for by the one after it to the same person; the reminder was not
    expect(store.failedSent(since).map((m) => [m.task, m.to, m.why])).toEqual([['k1', 'Ali', 'channel_not_found']]);
    store.sent({ source: 'digest', to: 'you', title: 'Daily', ok: false, why: 'ratelimited' });
    expect(store.failedSent(since).map((m) => [m.to, m.why])).toEqual([
      ['you', 'ratelimited'],
      ['Ali', 'channel_not_found'],
    ]);
  } finally {
    store.close();
  }
});

test('0014 puts where each digest landed on its messages row, from the digests the vacation record kept', () => {
  const dir = folder();
  const path = join(dir, 'companion.db');
  before(path, [], '0014_messages_where');
  const client = new Database(path);
  const add = client.query(
    'insert into messages (at_ms, source, task, "to", title, text, files, link, ok) values (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  add.run(1000, 'digest', null, 'you', 'Daily', 'one', '[]', 'https://w.slack.com/archives/D1/p1700000000000100', 1);
  add.run(2000, 'digest', null, 'you', 'Daily', 'two', '[]', 'https://w.slack.com/archives/D1/p1700000001000200', 1);
  add.run(3000, 'digest', null, 'you', 'Daily', 'none', '[]', '', 1); // no link: nothing to find
  add.run(
    4000,
    'message',
    't1',
    'Sara',
    'Message to Sara',
    'hi',
    '[]',
    'https://w.slack.com/archives/D1/p1700000000000100',
    1,
  );
  client
    .query('insert into store (key, value, updated_ms) values (?, ?, ?)')
    .run('vacation', JSON.stringify({ digests: ['D1 1700000000.000100', 'D1 1700000001.000200'] }), 1000);
  client.close();

  openCompanionDb(path).client.close();
  expect(read(path, 'select source, text, channel, ts, thread, why from messages order by at_ms')).toEqual([
    { source: 'digest', text: 'one', channel: 'D1', ts: '1700000000.000100', thread: null, why: '' },
    { source: 'digest', text: 'two', channel: 'D1', ts: '1700000001.000200', thread: null, why: '' },
    { source: 'digest', text: 'none', channel: null, ts: null, thread: null, why: '' },
    { source: 'message', text: 'hi', channel: null, ts: null, thread: null, why: '' }, // only digests are found again
  ]);
  expect(read(path, 'select count(*) as n from __drizzle_migrations')).toEqual([{ n: COMPANION_MIGRATIONS.length }]);
});

test('0014 on a database with no vacation record, or one that is not JSON, still adds the columns', () => {
  for (const value of [null, 'not json']) {
    const dir = folder();
    const path = join(dir, 'companion.db');
    before(path, [], '0014_messages_where');
    if (value !== null) {
      const client = new Database(path);
      client.query('insert into store (key, value, updated_ms) values (?, ?, ?)').run('vacation', value, 1);
      client.close();
    }
    openCompanionDb(path).client.close();
    expect(
      read(path, "select name from pragma_table_info('messages') where name in ('channel', 'ts', 'thread', 'why')"),
    ).toHaveLength(4);
  }
});
