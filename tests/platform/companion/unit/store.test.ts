// companion.db, settings.json and config.db as the companion writes and reads them.
import { Database } from 'bun:sqlite';
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONFIG_SQL } from '#packages/platform/src/companion/migrations.ts';
import { dumps, normalise } from '#packages/platform/src/companion/settings-rule.ts';
import { CompanionStore, noConfig } from '#packages/platform/src/companion/store.ts';
import type { Field } from '../../../../packages/platform/src/companion/tables.ts';

interface Table {
  fields: Field[];
  rows: { key: string; value: unknown; bot: unknown }[];
  file: { values: Record<string, unknown>; text: string };
}

const TABLE = JSON.parse(readFileSync(join(import.meta.dir, '../fixtures/settings_table.json'), 'utf8')) as Table;

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'companion-store-'));
  dirs.push(dir);
  return dir;
}

function open(dir = folder(), schema: Field[] = TABLE.fields): CompanionStore {
  return new CompanionStore({ name: 't', agent: 'agent', dir, schema });
}

function one(dir: string, sql: string): Record<string, unknown> {
  const db = new Database(join(dir, 'companion.db'), { readonly: true });
  try {
    return db.query(sql).get() as Record<string, unknown>;
  } finally {
    db.close();
  }
}

describe('the settings rule', () => {
  test('refusals say why, and the copy is written as the hub writes it', () => {
    const people = TABLE.fields.find((f) => f.key === 'access');
    if (!people) throw new Error('no people field');
    expect(normalise(people, ['U1', 'bad id'], 'Telegram')[1]).toEqual(["Not a Telegram person: 'bad id'"]);
    expect(dumps({ a: [] })).toBe('{\n "a": []\n}\n');
  });
});

describe('companion.db', () => {
  test('events are appended', () => {
    const dir = folder();
    const comp = open(dir);
    comp.event('sent', 'Message to Alex', { to: 'Alex', detail: 'Here you go' });
    comp.event('failed', 'x'.repeat(300), { ok: false });
    expect(one(dir, 'select count(*) n from events').n).toBe(2);
    expect(one(dir, 'select length(title) t, ok from events where id = 2')).toEqual({
      t: 200,
      ok: 0,
    });
    comp.close();
  });

  test('the store keeps any JSON per key and deletes keys', () => {
    const comp = open();
    comp.storePut({ 'task:C1:1.1': { title: 'x', items: [] }, 'tg:meta': { offset: 7 } });
    comp.storeDelete(['task:C1:1.1']);
    expect(comp.storeAll()).toEqual({ 'tg:meta': { offset: 7 } });
    expect(comp.done('x')).toBe(false);
    comp.markDone('x');
    expect(comp.done('x')).toBe(true);
    comp.close();
  });

  test('an older database gains the new tables and columns and keeps its rows, after a backup', () => {
    const dir = folder();
    const old = new Database(join(dir, 'companion.db'), { create: true });
    old.run('create table tasks (id text primary key, title text)');
    old.run("insert into tasks values ('t1', 'Old')");
    old.run('create table channels (app text, state text, detail text, link text, since float, updated float)');
    old.run("insert into channels values ('slack', 'live', '', '', 1.0, 1.0)");
    old.close();
    const comp = open(dir);
    // a card with no record left is a task that is gone: kept, never running again
    expect(one(dir, "select title, status from tasks where id = 't1'")).toEqual({ title: 'Old', status: 'failed' });
    // the channels table, the channels service's copy, is gone; the backup of the database as it was has it
    expect(one(dir, "select name from sqlite_master where name = 'channels'")).toBeNull();
    expect(existsSync(join(dir, '.pre-ts', '0000_baseline', 'companion.db'))).toBe(true);
    const kept = new Database(join(dir, '.pre-ts', '0000_baseline', 'companion.db'), { readonly: true });
    expect(kept.query('select app from channels').all()).toEqual([{ app: 'slack' }]);
    kept.close();
    comp.close();
    open(dir).close(); // a second start: nothing to migrate, nothing to back up again
  });

  test('heartbeat and the WhatsApp link file', () => {
    const dir = folder();
    const comp = open(dir);
    comp.heartbeat({ mode: 'tag', connected: true });
    const beat = JSON.parse(readFileSync(join(dir, 'heartbeat.json'), 'utf8')) as Record<string, unknown>;
    expect(beat).toMatchObject({ name: 't', agent: 'agent', mode: 'tag', connected: true });
    comp.whatsappLink({ state: 'code', code: 'ABCD-1234', expires: 9 });
    const path = join(dir, 'whatsapp-link.json');
    expect(Bun.file(path).size).toBeGreaterThan(0);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    comp.whatsappLink(null);
    expect(existsSync(path)).toBe(false);
    comp.close();
  });
});

describe("the hub's config.db", () => {
  test('reads as defaults until the hub writes it, then as written, an older hub one table short at a time', () => {
    const dir = folder();
    const comp = open(dir);
    const fresh = (): ReturnType<CompanionStore['config']> => {
      (comp as unknown as { configRead: [number, unknown] }).configRead = [0, noConfig()];
      return comp.config();
    };
    expect(fresh()).toEqual(noConfig());
    const db = new Database(join(dir, 'config.db'), { create: true });
    db.run('create table unrelated (x)');
    expect(fresh()).toEqual(noConfig());
    for (const stmt of CONFIG_SQL.split('--> statement-breakpoint')) db.run(stmt);
    db.run("insert into notice_prefs values ('approval', 'telegram', 1.0, '')");
    const rule = { id: 'a1', position: 0, enabled: true, match: {}, action: { do: 'approval' }, note: '' };
    db.run("insert into routing_rules values ('a1', 0, 1, '{}', '{\"do\": \"approval\"}', '', 1.0, '')");
    db.run("insert into instructions values ('companion', 'Be brief.', 1.0, '')");
    // the channels service keeps the feature values: an older config.db's table is not read
    db.run('create table channel_features (app text, feature text, value json, updated float, by text)');
    db.run("insert into channel_features values ('telegram', 'topics', 'false', 1.0, '')");
    const full = {
      notices: { approval: 'telegram' },
      rules: [rule],
      instructions: { companion: 'Be brief.' },
    };
    expect(fresh()).toEqual(full);
    for (const [table, gone] of [
      ['instructions', { instructions: {} }],
      ['routing_rules', { rules: [] }],
      ['notice_prefs', { notices: {} }],
    ] as const) {
      db.run(`drop table ${table}`);
      Object.assign(full, gone);
      expect(fresh()).toEqual(full);
    }
    db.close();
    expect(existsSync(join(dir, 'config.db-wal'))).toBe(false);
    comp.close();
  });
});
