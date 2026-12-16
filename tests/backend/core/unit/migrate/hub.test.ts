// What the hub keeps on disk and its first start over the Python hub's data: secrets stay private and keep their file,
// the data files move into hub.db once (every push subscription, Bark setting, snooze and push log kept, the old files
// set aside), and config.db is brought to the drizzle schema once, with a copy of the Python file kept. Fixtures:
// test/fixtures/python (made by the Python hub's code).
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createPublicKey } from 'node:crypto';
import { dirname, join } from 'node:path';
import { b64 } from '#backend/src/features/push/index.ts';
import { KEPT_FOLDER } from '#backend/src/features/overview/index.ts';
import { Effect } from 'effect';
import { CONFIG_MIGRATIONS } from '@agentlab/platform/companion';
import { CONFIG_STEP, migrate as migrating, migrationsFile } from '#backend/src/features/routing-rules/index.ts';
import { rowsOf } from '#tests/backend/support/hub/companion-db.ts';
import { startHub, testHub, type TestHub, type TestServices } from '#tests/backend/support/hub/harness.ts';
import { REPO } from '#tests/support/repo.ts';

const PYTHON = join(REPO, 'tests', 'backend', 'support', 'hub', 'fixtures', 'python');
const PERSON = 'admin@example.com';
const migrate = (env: Parameters<typeof migrating>[0]) => Effect.runSync(migrating(env));

let t: TestHub;
let started: TestServices[];
let warned: string[];
beforeEach(() => {
  t = testHub();
  started = [];
  warned = [];
});
afterEach(() => {
  for (const h of started) h.close();
});

// A data file as the Python hub wrote it (kept as <name>.txt, so the formatter leaves its bytes alone).
const fixture = (rel: string): string => readFileSync(join(PYTHON, `${rel}.txt`), 'utf8');
const stored = (rel: string): string => readFileSync(join(t.env.data, rel), 'utf8');

function copyFixture(rel: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  writeFileSync(to, fixture(rel));
}

const DATA = [
  `notify/${PERSON}.json`,
  `notify/${PERSON}.log.json`,
  `push/${PERSON}.json`,
  `inbox/${PERSON}.json`,
  'display.json',
];

// The Python hub's data files, as they are on disk before the first start of hub v2.
function pythonFiles(): void {
  for (const rel of DATA) copyFixture(`data/${rel}`, join(t.env.data, rel));
}

// The hub's start: it opens hub.db and imports what the old files hold.
function start(): TestServices {
  const said = (...parts: unknown[]): void => {
    warned.push(parts.map(String).join(' '));
  };
  const hub = startHub(t.env, {
    background: t.background,
    fetch: t.up.fetch,
    log: { info: () => {}, warn: said, error: said },
  });
  started.push(hub);
  return hub;
}

// config.db as the Python hub's companion left it.
function pythonConfig(): string {
  const db = join(t.env.companions, 'scout', 'config.db');
  mkdirSync(join(t.env.companions, 'scout'), { recursive: true });
  cpSync(join(PYTHON, 'companions', 'scout', 'config.db'), db);
  return db;
}

describe('files', () => {
  test('a new companion secret is private and an existing one keeps its file', () => {
    const name = 'companions/scout/user-token.txt';
    const path = join(t.env.secrets, name);
    t.hub.secrets.save(name, 'xoxp-1', true);
    const first = statSync(path);
    expect(first.mode & 0o777).toBe(0o600);
    if (process.getuid?.() === 0) expect(first.uid).toBe(1000); // the companion's user reads it
    chmodSync(path, 0o640);
    t.hub.secrets.save(name, 'xoxp-2');
    const again = statSync(path);
    expect([again.ino, again.mode & 0o777]).toEqual([first.ino, 0o640]);
    expect(t.hub.secrets.value(name)).toBe('xoxp-2');
    expect(statSync(join(t.env.secrets, '.versions')).mode & 0o077).toBe(0);
  });
});

describe('first start over the Python hub', () => {
  test("the Python hub's files move into hub.db and are set aside as they were", () => {
    pythonFiles();
    const pem = join(t.env.data, 'push', 'vapid.pem');
    // the Python hub's key: PKCS8 PEM, as cryptography writes it
    const made = Bun.spawnSync(['openssl', 'genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256']);
    writeFileSync(pem, made.stdout, { mode: 0o600 });
    const before = readFileSync(pem, 'utf8');
    const point = createPublicKey(before).export({ format: 'jwk' });
    const raw = Buffer.concat([
      Buffer.from([4]),
      Buffer.from(point.x ?? '', 'base64url'),
      Buffer.from(point.y ?? '', 'base64url'),
    ]);
    const hub = start();
    expect(hub.webpush.publicKey()).toBe(b64(raw)); // browsers' subscriptions stay bound to it

    expect(hub.push.subscriptions(PERSON).map((s) => s.endpoint)).toEqual(['https://web.push.apple.com/QExample']);
    expect(hub.push.settings(PERSON)).toMatchObject({ device_key: 'ExampleDeviceKey', encrypt: true, min_minutes: 5 });
    expect(hub.push.history(PERSON).map((s) => s.title)).toEqual(['Agents · admin']);
    expect(hub.inbox.snoozed(PERSON)).toEqual({ 'scout/t2': 4102444800000 });
    expect(hub.display.load()).toEqual({ presenting: true, items: { 'page.secrets': 'hide' } });

    for (const rel of DATA) {
      expect(existsSync(join(t.env.data, rel))).toBe(false);
      expect([rel, stored(join(KEPT_FOLDER, rel))]).toEqual([rel, fixture(`data/${rel}`)]);
    }
    expect([readFileSync(pem, 'utf8'), statSync(pem).mode & 0o777]).toEqual([before, 0o600]);
    expect(warned).toEqual([]);
  });

  test('a second start over the same files imports nothing twice', () => {
    pythonFiles();
    start();
    pythonFiles(); // the old files are back (a restore): they are recorded, so they are only set aside again
    const hub = start();
    expect(hub.push.subscriptions(PERSON)).toHaveLength(1);
    expect(hub.push.history(PERSON)).toHaveLength(1);
    expect(hub.inbox.snoozed(PERSON)).toEqual({ 'scout/t2': 4102444800000 });
    for (const rel of DATA) expect(existsSync(join(t.env.data, rel))).toBe(false);
  });

  test('a file nobody of the cluster owns stays where it is, and is said', () => {
    pythonFiles();
    copyFixture(`data/inbox/${PERSON}.json`, join(t.env.data, 'inbox', 'stranger_example.org.json'));
    const hub = start();
    expect(existsSync(join(t.env.data, 'inbox', 'stranger_example.org.json'))).toBe(true);
    expect(warned.some((w) => w.includes('stranger_example.org.json'))).toBe(true);
    expect(hub.inbox.snoozed(PERSON)).toEqual({ 'scout/t2': 4102444800000 });
  });

  test("config.db gets drizzle's journal once, its settings kept and the Python file copied first", () => {
    const db = pythonConfig();
    chmodSync(db, 0o640);
    const inode = statSync(db).ino;
    expect(migrate(t.env)).toEqual([CONFIG_STEP]);

    const copy = join(t.env.companions, 'scout', '.pre-ts-hub', '0000_baseline', 'config.db');
    expect(rowsOf(copy, 'select app, home, paused from channel_settings order by app')).toEqual(
      rowsOf(
        join(PYTHON, 'companions', 'scout', 'config.db'),
        'select app, home, paused from channel_settings order by app',
      ),
    );
    expect(rowsOf(copy, "select name from sqlite_master where name = '__drizzle_migrations'")).toEqual([]);
    expect(rowsOf(db, 'select count(*) from __drizzle_migrations')).toEqual([[CONFIG_MIGRATIONS.length]]);
    expect([statSync(db).ino, statSync(db).mode & 0o777]).toEqual([inode, 0o640]); // the companion reads this file

    const config = t.hub.rules;
    const dir = t.hub.companions.folder('scout');
    const legacy: unknown[][] = config.legacySettings(dir)?.map((r) => [r.app, r.home, r.paused]) ?? [];
    expect(legacy).toEqual(rowsOf(db, 'select app, home, paused from channel_settings order by app')); // the service takes these over
    const routing = config.routing(dir, ['slack', 'telegram']);
    expect(routing.rules.map((r) => [r.id, r.note, r.action])).toEqual([
      ['a1b2c3d4', 'team posts', { do: 'post', channel: 'C0TEAM' }],
    ]);
    expect(routing.notices.approval).toBe('home');
    expect(config.instructions(dir, ['slack', 'telegram'])['companion']).toBe('Answer in English.');
    // the service takes these over too
    expect(config.legacyFeatures(dir)?.map((r) => [r.app, r.feature, r.value])).toEqual([['slack', 'errands', true]]);

    const record = readFileSync(migrationsFile(t.env), 'utf8');
    expect(migrate(t.env)).toEqual([]); // a second start does nothing
    expect(readFileSync(migrationsFile(t.env), 'utf8')).toBe(record);
    expect(rowsOf(db, 'select count(*) from __drizzle_migrations')).toEqual([[CONFIG_MIGRATIONS.length]]);
  });

  test('a hub with no data yet records the step and makes nothing else', () => {
    expect(migrate(t.env)).toEqual([CONFIG_STEP]);
    expect(existsSync(join(t.env.companions, 'scout', 'config.db'))).toBe(false);
    expect(Object.keys(JSON.parse(readFileSync(migrationsFile(t.env), 'utf8')) as object)).toEqual([CONFIG_STEP]);
  });
});
