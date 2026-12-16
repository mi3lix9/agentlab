// The companion's settings in companion.db, the one place they are kept: each read through the settings rule, changed by
// the companion itself or through `patch` (the hub's and the host's way, every value checked), and an older release's
// settings.json taken in once and removed.
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { openCompanionDb, type Field } from '@agentlab/platform/companion';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CompanionsSettingsRepository,
  CompanionsSettingsService,
  LEFTOVER_FILE,
  type SettingsChange,
} from '#backend/src/features/companions/index.ts';
import { Database } from '#backend/src/core/database.ts';
import { REPO } from '#tests/support/repo.ts';

interface Table {
  fields: Field[];
  rows: { key: string; value: unknown; bot: unknown; hub: unknown }[];
  file: { values: Record<string, unknown>; text: string };
}

const TABLE = JSON.parse(
  readFileSync(join(REPO, 'tests', 'platform', 'companion', 'fixtures', 'settings_table.json'), 'utf8'),
) as Table;

const dirs: string[] = [];
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).toReversed()) await close();
});
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'companion-settings-'));
  dirs.push(dir);
  return dir;
}

interface Opened {
  value: (key: string) => unknown;
  set: (values: Record<string, unknown>, by?: string) => void;
  patch: (change: SettingsChange) => number;
  rows: () => { key: string; value: string; version: number; by: string }[];
}

// The service over a companion.db in `dir`, as the companion starts it.
function start(dir: string): Opened {
  const { db, client } = openCompanionDb(join(dir, 'companion.db'));
  const layer = CompanionsSettingsService.layer({ dir, schema: TABLE.fields }).pipe(
    Layer.provide(CompanionsSettingsRepository.layer),
    Layer.provide(Database.layer(Object.assign(db, { $client: client }))),
  );
  const runtime = ManagedRuntime.make(layer);
  closers.push(
    async () => {
      await runtime.dispose();
    },
    () => {
      client.close();
    },
  );
  const run = <A, E>(use: (s: CompanionsSettingsService['Service']) => Effect.Effect<A, E>): A =>
    runtime.runSync(Effect.flatMap(Effect.service(CompanionsSettingsService), use));
  return {
    value: (key) => run((s) => s.value(key)),
    set: (values, by = 'companion') => {
      run((s) => s.set(values, by));
    },
    patch: (change) => run((s) => s.patch(change)),
    rows: () =>
      client.query('select key, value, version, by from settings order by key').all() as ReturnType<Opened['rows']>,
  };
}

describe('settings', () => {
  test.each(TABLE.rows.map((r) => [`${r.key}=${JSON.stringify(r.value)}`, r] as const))(
    'a setting reads with its refused entries left out: %s',
    (_name, row) => {
      const s = start(folder());
      s.set({ [row.key]: row.value });
      expect(s.value(row.key)).toEqual(row.bot);
    },
  );

  test('the companion’s own change is one version in the table, and no settings.json is made', () => {
    const dir = folder();
    const s = start(dir);
    expect(s.value('mode')).toBe('tag');
    s.set(TABLE.file.values);
    expect(new Set(s.rows().map((r) => [r.version, r.by].join(',')))).toEqual(new Set(['1,companion']));
    s.set({ org: 'Café Ölmüller' }, 'owner');
    expect(s.rows().find((r) => r.key === 'org')).toMatchObject({ version: 2, by: 'owner' });
    expect(existsSync(join(dir, LEFTOVER_FILE))).toBe(false);
  });

  test.each(TABLE.rows.map((r) => [`${r.key}=${JSON.stringify(r.value)}`, r] as const))(
    'a patch checks its value like the hub does: %s',
    (_name, row) => {
      const s = start(folder());
      if (row.hub === null) {
        expect(() => s.patch({ values: { [row.key]: row.value }, by: 'hub' })).toThrow();
        expect(s.rows()).toEqual([]);
      } else {
        s.patch({ values: { [row.key]: row.value }, by: 'hub' });
        expect(JSON.parse(s.rows()[0]?.value ?? 'null')).toEqual(row.hub);
      }
    },
  );

  test('a patch is one version by whoever sent it and refuses what is no setting', () => {
    const s = start(folder());
    expect(s.patch({ values: { mode: 'team', org: 'Acme' }, by: 'hub' })).toBe(1);
    expect(s.patch({ values: { org: 'Initech' }, by: 'agent:sara' })).toBe(2);
    expect(s.rows().map((r) => [r.key, r.version, r.by])).toEqual([
      ['mode', 1, 'hub'],
      ['org', 2, 'agent:sara'],
    ]);
    expect(() => s.patch({ values: { nope: 1 }, by: 'hub' })).toThrow('nope is not one of its settings');
    expect(s.patch({ values: {}, by: 'hub' })).toBe(2); // nothing to change is no new version
  });

  test('a patch over settings that changed since the caller read them is refused, and one over the newest is taken', () => {
    const s = start(folder());
    s.set({ access: ['U1'] });
    expect(() => s.patch({ values: { access: ['U1', 'U2'] }, by: 'hub', ifVersion: 0 })).toThrow('changed meanwhile');
    expect(s.value('access')).toEqual(['U1']);
    expect(s.patch({ values: { access: ['U1', 'U2'] }, by: 'hub', ifVersion: 1 })).toBe(2);
    expect(s.value('access')).toEqual(['U1', 'U2']);
  });

  test('a switch turned off and on again (the Reviews one) is read on the very next call', () => {
    const s = start(folder());
    expect(s.value('auto_retry')).toBe(true);
    s.patch({ values: { auto_retry: false }, by: 'hub' });
    expect(s.value('auto_retry')).toBe(false);
    s.patch({ values: { auto_retry: true }, by: 'hub' });
    expect(s.value('auto_retry')).toBe(true);
  });

  test('an older release’s settings.json is taken in once at start, read back, and removed', async () => {
    const dir = folder();
    const first = start(dir);
    first.set({ mode: 'team' });
    for (const close of closers.splice(0).toReversed()) await close();
    // the hub's last write before the upgrade, not yet taken in, and a value the table already holds
    writeFileSync(join(dir, LEFTOVER_FILE), JSON.stringify({ mode: 'team', org: 'Acme', access: ['U1'] }));
    const again = start(dir);
    expect(again.value('org')).toBe('Acme');
    expect(again.value('access')).toEqual(['U1']);
    expect(again.rows().map((r) => [r.key, r.by])).toEqual([
      ['access', LEFTOVER_FILE],
      ['mode', 'companion'], // equal already: left as it was
      ['org', LEFTOVER_FILE],
    ]);
    expect(existsSync(join(dir, LEFTOVER_FILE))).toBe(false);
    for (const close of closers.splice(0).toReversed()) await close();
    expect(start(dir).rows()).toHaveLength(3); // nothing left to take in
  });

  test('a settings.json that is no JSON object is left alone', () => {
    const dir = folder();
    writeFileSync(join(dir, LEFTOVER_FILE), '{"mode": ');
    const s = start(dir);
    expect(s.value('mode')).toBe('tag');
    expect(readFileSync(join(dir, LEFTOVER_FILE), 'utf8')).toBe('{"mode": ');
  });
});
