// channels.db v2: an older service's database (every channel's config as JSON, seconds, no foreign keys) is converted
// once, with a copy kept first, and what pointed at nothing is listed and left out. Opening it again changes nothing.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { sql } from 'drizzle-orm';
import { join } from 'node:path';
import { MIGRATIONS } from '#backend/src/core/database.ts';
import { openChannels } from '#tests/backend/support/channels/db.ts';

let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'channels-migration-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const attach = (companion: string, more: object = {}): object => ({
  companion,
  name: companion.toUpperCase(),
  default: false,
  triggers: [],
  access: [],
  hooks: null,
  ...more,
});

// channels.db as the first two migrations made it (their journal names the way the older service recorded them)
function olderDb(path: string): void {
  const old = join(dir, 'older-migrations');
  mkdirSync(old);
  for (const folder of ['20261205000000_baseline', '20261207000000_buttons']) {
    cpSync(join(MIGRATIONS.channels, folder), join(old, folder), { recursive: true });
  }
  openChannels(path, old).close();
  const db = new Database(path);
  db.run("update __drizzle_migrations set name = '0000_baseline' where name like '%baseline'");
  db.run("update __drizzle_migrations set name = '0001_buttons' where name like '%buttons'");
  const slack = {
    id: 'leafy-slack',
    app: 'slack',
    owner: 'sam',
    label: 'Slack',
    attach: [attach('leafy', { default: true })],
  };
  const shared = {
    id: 'home-whatsapp',
    app: 'whatsapp',
    owner: 'sam',
    label: 'Home',
    attach: [
      attach('leafy', { default: true, access: ['U1'] }),
      attach('sage', { triggers: ['/sage', 'sage'], hooks: 'http://sage:8080/hooks' }),
    ],
  };
  const unknownApp = { id: 'old-signal', app: 'signal', owner: 'sam', label: 'Signal', attach: [] };
  for (const c of [slack, shared, unknownApp]) {
    db.query('insert into channels (id, config, snapshot, updated) values (?, ?, ?, ?)').run(
      c.id,
      JSON.stringify(c),
      JSON.stringify({ value: 'live' }),
      1_800_000_000.5,
    );
  }
  db.run("insert into owners values ('leafy-slack', 'U_OWNER')");
  db.run("insert into threads values ('leafy-slack', 'C1', '1.1', 'leafy', 1800000001.25)");
  db.run("insert into threads values ('home-whatsapp', 'G1', 't', 'sage', 1800000002)");
  db.run("insert into threads values ('gone-channel', 'G1', 't', 'leafy', 1800000002)"); // its channel was removed
  db.run("insert into threads values ('leafy-slack', 'C1', '2.2', 'sage', 1800000002)"); // sage left it
  db.run("insert into contacts values ('home-whatsapp', 'friend@s.whatsapp.net', 1800000003)");
  db.run("insert into store values ('home-whatsapp', 'wa:device', '\"leafy\"')");
  db.run(
    `insert into policies values ('home-whatsapp', 'sage', '{"access":["U2","U3"],"dryRun":true,"features":{"group_direct":true,"topics":false,"trigger":"/word","native":false,"errands":true,"a":true}}', 1800000004)`,
  );
  db.run('insert into policies values (\'leafy-slack\', \'ghost\', \'{"access":[],"dryRun":false,"features":{}}\', 1)');
  db.run(
    `insert into links values ('home-whatsapp', '{"state":"code","code":"ABCD","expires":1800000100,"at":1800000050}', 1800000050)`,
  );
  db.run("insert into buttons values ('leafy-slack', 'C1', '1.1', 'abc', 1800000005)");
  db.close();
}

const rows = (path: string, sql: string): unknown[][] => {
  const db = new Database(path, { readonly: true });
  try {
    return db.query(sql).values();
  } finally {
    db.close();
  }
};

test('an older channels.db is converted once, with a copy kept, and opening it again changes nothing', () => {
  const path = join(dir, 'channels.db');
  olderDb(path);
  const first = openChannels(path);
  // listed before the migration leaves them out
  expect(first.orphans.sort()).toEqual([
    'policies: 1 row(s) of ghost, no longer attached to leafy-slack',
    'threads: 1 row(s) of sage, no longer attached to leafy-slack',
    'threads: 1 row(s) of the removed channel gone-channel',
  ]);
  first.close();

  expect(rows(path, 'select id, app, owner_id, label, app_owner, updated_ms from channels order by id')).toEqual([
    ['home-whatsapp', 'whatsapp', 'sam', 'Home', null, 1_800_000_000_500],
    ['leafy-slack', 'slack', 'sam', 'Slack', 'U_OWNER', 1_800_000_000_500],
  ]); // a record of an app agentlab does not know is left behind
  expect(
    rows(path, 'select channel_id, companion_id, name, is_default, hooks, home, paused from attachments order by 1, 2'),
  ).toEqual([
    ['home-whatsapp', 'leafy', 'LEAFY', 1, null, 0, 0],
    ['home-whatsapp', 'sage', 'SAGE', 0, 'http://sage:8080/hooks', 0, 0],
    ['leafy-slack', 'leafy', 'LEAFY', 1, null, 0, 0],
  ]);
  expect(rows(path, 'select companion_id, position, word from attachment_triggers order by position')).toEqual([
    ['sage', 0, '/sage'],
    ['sage', 1, 'sage'],
  ]);
  expect(rows(path, 'select companion_id, user_id from attachment_access')).toEqual([['leafy', 'U1']]);
  expect(rows(path, 'select channel_id, companion_id, dry_run from policies')).toEqual([['home-whatsapp', 'sage', 1]]);
  // the policy's values that differ from a feature's default (errands, native: the defaults; a: no feature) are the
  // owner's, kept on the attachment; the policies have no features column any more
  expect(
    rows(
      path,
      'select channel_id, companion_id, feature, value, setting_by, updated_ms from attachment_features order by feature',
    ),
  ).toEqual([
    ['home-whatsapp', 'sage', 'group_direct', 'true', '', 1_800_000_004_000],
    ['home-whatsapp', 'sage', 'topics', 'false', '', 1_800_000_004_000],
    ['home-whatsapp', 'sage', 'trigger', '"/word"', '', 1_800_000_004_000],
  ]);
  expect(rows(path, "select count(*) from pragma_table_info('policies') where name = 'features'")).toEqual([[0]]);
  expect(rows(path, 'select user_id from policy_access order by 1')).toEqual([['U2'], ['U3']]);
  expect(rows(path, 'select channel_id, conversation, thread, companion_id, at_ms from threads order by 1')).toEqual([
    ['home-whatsapp', 'G1', 't', 'sage', 1_800_000_002_000],
    ['leafy-slack', 'C1', '1.1', 'leafy', 1_800_000_001_250],
  ]);
  expect(rows(path, 'select * from contacts')).toEqual([['home-whatsapp', 'friend@s.whatsapp.net', 1_800_000_003_000]]);
  expect(rows(path, 'select * from store')).toEqual([['home-whatsapp', 'wa:device', '"leafy"']]);
  expect(rows(path, 'select channel_id, state, code, expires_ms, at_ms from whatsapp_links')).toEqual([
    ['home-whatsapp', 'code', 'ABCD', 1_800_000_100_000, 1_800_000_050_000],
  ]);
  expect(rows(path, 'select * from buttons')).toEqual([['leafy-slack', 'C1', '1.1', 'abc', 1_800_000_005_000]]);
  expect(rows(path, "select name from sqlite_master where name like '%\\_v1' escape '\\' or name = 'owners'")).toEqual(
    [],
  );
  expect(
    rows(path, "select count(*) from __drizzle_migrations where name in ('0000_baseline', '0001_buttons')"),
  ).toEqual([[0]]);
  expect(readdirSync(join(dir, 'backups'))).toHaveLength(1); // the database as it was
  expect(rows(join(dir, 'backups', readdirSync(join(dir, 'backups'))[0] ?? ''), 'select count(*) from owners')).toEqual(
    [[1]],
  );

  // opening it again does nothing: no second copy, nothing listed, the same rows
  const before = rows(
    path,
    'select (select count(*) from channels), (select count(*) from threads), (select count(*) from attachments)',
  );
  const again = openChannels(path);
  expect(again.orphans).toEqual([]);
  again.close();
  expect(rows(path, 'select count(*) from attachment_features')).toEqual([[3]]);
  expect(
    rows(
      path,
      'select (select count(*) from channels), (select count(*) from threads), (select count(*) from attachments)',
    ),
  ).toEqual(before);
  expect(readdirSync(join(dir, 'backups'))).toHaveLength(1);
});

test('a database made new needs no copy and has foreign keys on', () => {
  const path = join(dir, 'fresh', 'channels.db');
  mkdirSync(join(dir, 'fresh'));
  const opened = openChannels(path);
  expect(existsSync(join(dir, 'fresh', 'backups'))).toBe(false);
  expect(opened.db.all<{ foreign_keys: number }>(sql`pragma foreign_keys`)).toEqual([{ foreign_keys: 1 }]);
  opened.close();
});

// channels.db as the migrations before the one that made the transports' times ms left it
function beforeTimesMs(path: string): void {
  const old = join(dir, 'before-times-ms');
  mkdirSync(old);
  for (const folder of readdirSync(MIGRATIONS.channels).filter((f) => f < '20261214100000_times_ms')) {
    cpSync(join(MIGRATIONS.channels, folder), join(old, folder), { recursive: true });
  }
  openChannels(path, old).close();
}

test("the transports' rows hold ms, only where a number is a time of ours, and opening again changes nothing", () => {
  const path = join(dir, 'times', 'channels.db');
  mkdirSync(join(dir, 'times'));
  beforeTimesMs(path);
  const db = new Database(path);
  db.run(
    "insert into channels (id, app, owner_id, label, updated_ms) values ('wa', 'whatsapp', 'sam', 'W', 1), ('tg', 'telegram', 'sam', 'T', 1)",
  );
  const put = db.query('insert into store (channel_id, key, value) values (?, ?, ?)');
  const meta = {
    owner: 'a@s.whatsapp.net',
    last: 1_800_000_000.123456, // a ts, WhatsApp's own id minted in seconds: it stays
    heard: 1_800_000_100.5,
    calls: { 'a.b@s.whatsapp.net': 1_800_000_001, 'g@g.us': 1_800_000_002.25 },
    commands: { 'c@s.whatsapp.net': 1_800_000_003 },
    guests: { 'p@s.whatsapp.net': { who: 'p', at: 1_800_000_004 } },
    hold: { state: 'banned', until: 1_800_009_999 },
    timelock: {},
    names: { 'a@s.whatsapp.net': 'Alex' },
  };
  put.run('wa', 'wa:meta', JSON.stringify(meta));
  put.run(
    'wa',
    'wa:log:a@s.whatsapp.net',
    JSON.stringify([
      { ts: '1800000000.100000', id: 'A', at: 1_800_000_000.5, shown: 1_800_000_001, call: 'working' },
      { ts: '1800000001.100000', id: 'B', at: 1_800_000_001.5 },
    ]),
  );
  put.run('wa', 'wa:log:empty@g.us', '[]');
  put.run('wa', 'wa:sent', '["A","B"]');
  put.run('wa', 'wa:device', '"leafy"');
  put.run(
    'tg',
    'tg:log:5:',
    JSON.stringify([
      { id: '1', at: 1_800_000_005 },
      { id: '2', at: 1_800_000_006 },
    ]),
  );
  put.run('tg', 'tg:guest:chat:guest_1_2', JSON.stringify({ at: 1_800_000_007, ts: '5', state: 'held' }));
  put.run('tg', 'tg:guest:conv:c', JSON.stringify({ first: 'x', at: 1_800_000_008 }));
  put.run('tg', 'tg:idx:5', JSON.stringify({ '1': 0 }));
  db.close();

  openChannels(path).close();
  const stored = (key: string): unknown =>
    JSON.parse(String(rows(path, `select value from store where key = '${key}'`)[0]?.[0]));
  expect(stored('wa:meta')).toEqual({
    ...meta,
    heard: 1_800_000_100_500,
    calls: { 'a.b@s.whatsapp.net': 1_800_000_001_000, 'g@g.us': 1_800_000_002_250 },
    commands: { 'c@s.whatsapp.net': 1_800_000_003_000 },
    guests: { 'p@s.whatsapp.net': { who: 'p', at: 1_800_000_004_000 } },
    hold: { state: 'banned', until: 1_800_009_999_000 },
  });
  expect(stored('wa:log:a@s.whatsapp.net')).toEqual([
    { ts: '1800000000.100000', id: 'A', at: 1_800_000_000_500, shown: 1_800_000_001_000, call: 'working' },
    { ts: '1800000001.100000', id: 'B', at: 1_800_000_001_500 },
  ]);
  expect(stored('wa:log:empty@g.us')).toEqual([]);
  expect(stored('wa:sent')).toEqual(['A', 'B']);
  expect(stored('wa:device')).toBe('leafy');
  expect(stored('tg:log:5:')).toEqual([
    { id: '1', at: 1_800_000_005_000 },
    { id: '2', at: 1_800_000_006_000 },
  ]);
  expect(stored('tg:guest:chat:guest_1_2')).toEqual({ at: 1_800_000_007_000, ts: '5', state: 'held' });
  expect(stored('tg:guest:conv:c')).toEqual({ first: 'x', at: 1_800_000_008_000 });
  expect(stored('tg:idx:5')).toEqual({ '1': 0 });
  expect(rows(path, 'select count(*) from store')).toEqual([[9]]);

  const once = rows(path, 'select channel_id, key, value from store order by 1, 2');
  openChannels(path).close();
  expect(rows(path, 'select channel_id, key, value from store order by 1, 2')).toEqual(once);
});

test('the people list is added beside what is there: every existing row stays, a copy is kept, opening again changes nothing', () => {
  const path = join(dir, 'people', 'channels.db');
  mkdirSync(join(dir, 'people'));
  const old = join(dir, 'before-people');
  mkdirSync(old);
  for (const folder of readdirSync(MIGRATIONS.channels).filter((f) => f < '20261214200000_people')) {
    cpSync(join(MIGRATIONS.channels, folder), join(old, folder), { recursive: true });
  }
  openChannels(path, old).close();
  const db = new Database(path);
  db.run(
    "insert into channels (id, app, owner_id, label, updated_ms) values ('wa', 'whatsapp', 'sam', 'W', 1), ('tg', 'telegram', 'sam', 'T', 1)",
  );
  db.run("insert into store (channel_id, key, value) values ('wa', 'wa:device', '\"leafy\"'), ('tg', 'tg:x', '1')");
  db.close();
  const tables = ['channels', 'store', 'attachments', 'threads', 'policies'];
  const counted = (): unknown[][] => tables.map((t) => rows(path, `select count(*) from ${t}`)[0] ?? []);
  const before = counted();
  const content = rows(path, 'select channel_id, key, value from store order by 1, 2');

  openChannels(path).close();
  expect(counted()).toEqual(before);
  expect(rows(path, 'select channel_id, key, value from store order by 1, 2')).toEqual(content);
  for (const t of ['persons', 'identities', 'person_links', 'person_apart']) {
    expect(rows(path, `select count(*) from ${t}`)).toEqual([[0]]);
  }
  expect(readdirSync(join(dir, 'people', 'backups')).length).toBeGreaterThan(0);

  openChannels(path).close();
  expect(counted()).toEqual(before);
});
