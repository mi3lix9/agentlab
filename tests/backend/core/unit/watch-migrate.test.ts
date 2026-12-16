import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { WatchMigrate } from '#backend/src/core/watch-migrate.ts';

const migrateWatchFolder = (watch: string): string[] => Effect.runSync(WatchMigrate.make().migrate(watch));

const root = mkdtempSync(join(tmpdir(), 'watch-migrate-'));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

let watch = '';
let count = 0;
beforeEach(() => {
  watch = join(root, `w${++count}`);
  mkdirSync(watch);
});

const path = (name: string): string => join(watch, name);
const put = (name: string, value: unknown): void => {
  writeFileSync(path(name), typeof value === 'string' ? value : JSON.stringify(value));
};
const get = (name: string): unknown => JSON.parse(readFileSync(path(name), 'utf8')) as unknown;
const lines = (name: string): unknown[] =>
  readFileSync(path(name), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as unknown);

const ALL = ['ms-events', 'ms-cleanup', 'ms-alerts', 'ms-containers'];

describe('the watcher folder made epoch ms', () => {
  test('an empty folder has nothing to convert; every step is still recorded', () => {
    expect(migrateWatchFolder(watch)).toEqual(ALL);
    expect(Object.keys(get('.migrations.json') as object)).toEqual(ALL);
    expect(existsSync(path('.pre-ms'))).toBe(false);
  });

  test('events.jsonl: each line\'s "at" times 1000, the rest of the line untouched, a damaged line kept', () => {
    put(
      'events.jsonl',
      `${JSON.stringify({ at: 1_700_000_000.5, kind: 'deploy', title: 'x', bytes: 5, ok: true })}\nnot json\n${JSON.stringify({ at: 1_700_000_100, kind: 'secret' })}\n`,
    );
    expect(migrateWatchFolder(watch)).toEqual(ALL);
    expect(readFileSync(path('events.jsonl'), 'utf8').split('\n')[1]).toBe('not json');
    const [first, , third] = readFileSync(path('events.jsonl'), 'utf8').split('\n');
    expect(JSON.parse(first ?? '')).toEqual({ at: 1_700_000_000_500, kind: 'deploy', title: 'x', bytes: 5, ok: true });
    expect(JSON.parse(third ?? '')).toEqual({ at: 1_700_000_100_000, kind: 'secret' });
    expect(statSync(path('.pre-ms/events.jsonl')).mode & 0o777).toBe(0o600);
  });

  test("cleanup.json: the runs' and the preview's at and took; freed and item bytes are not times", () => {
    put('cleanup.json', {
      preview: { at: 1_700_000_050, took: 3, dry: true, freed: 1_700_000_000, items: [{ bytes: 2_000_000_000 }] },
      runs: [{ at: 1_700_000_000, took: 74, dry: false, freed: 2_100_000_000, items: [{ bytes: 5 }] }],
    });
    migrateWatchFolder(watch);
    expect(get('cleanup.json')).toEqual({
      preview: {
        at: 1_700_000_050_000,
        took: 3000,
        dry: true,
        freed: 1_700_000_000,
        items: [{ bytes: 2_000_000_000 }],
      },
      runs: [{ at: 1_700_000_000_000, took: 74_000, dry: false, freed: 2_100_000_000, items: [{ bytes: 5 }] }],
    });
  });

  test("alerts.json: holdS and clearS become holdMs and clearMs, the machines' since times, the notices and the watchdog", () => {
    put('alerts.json', {
      machines: {
        'disk:pool': { value: 'firing', context: { holdS: 120, clearS: 300, since: 1_700_000_000, clearSince: null } },
        other: { value: 'ok', context: { since: 1_700_000_001, extra: 9 } },
      },
      notices: [{ at: 1_700_000_002, key: 'k', text: 't' }],
      watchdog: { seen: 1_700_000_003, other: 7 },
      sent: [1, 2],
    });
    migrateWatchFolder(watch);
    expect(get('alerts.json')).toEqual({
      machines: {
        'disk:pool': {
          value: 'firing',
          context: { holdMs: 120_000, clearMs: 300_000, since: 1_700_000_000_000, clearSince: null },
        },
        other: { value: 'ok', context: { since: 1_700_000_001_000, extra: 9 } },
      },
      notices: [{ at: 1_700_000_002_000, key: 'k', text: 't' }],
      watchdog: { seen: 1_700_000_003_000, other: 7 },
      sent: [1, 2],
    });
  });

  test('containers.json: its at', () => {
    put('containers.json', { at: 1_700_000_000, items: [{ name: 'a', created: '2026-11-01T09:00:00Z' }], stacks: [] });
    migrateWatchFolder(watch);
    expect(get('containers.json')).toEqual({
      at: 1_700_000_000_000,
      items: [{ name: 'a', created: '2026-11-01T09:00:00Z' }],
      stacks: [],
    });
  });

  test('a second start changes nothing, and files agentctl keeps in seconds are never touched', () => {
    put('events.jsonl', `${JSON.stringify({ at: 1_700_000_000, kind: 'deploy' })}\n`);
    put('containers.json', { at: 1_700_000_000 });
    put('usage.json', { at: 1_700_000_000, scan: { at: 1_700_000_000, took: 4 } });
    put('autoheal.jsonl', `${JSON.stringify({ at: 1_700_000_000 })}\n`);
    migrateWatchFolder(watch);
    const once = ['events.jsonl', 'containers.json', 'usage.json', 'autoheal.jsonl'].map((f) =>
      readFileSync(path(f), 'utf8'),
    );
    expect(migrateWatchFolder(watch)).toEqual([]);
    expect(
      ['events.jsonl', 'containers.json', 'usage.json', 'autoheal.jsonl'].map((f) => readFileSync(path(f), 'utf8')),
    ).toEqual(once);
    expect(get('usage.json')).toEqual({ at: 1_700_000_000, scan: { at: 1_700_000_000, took: 4 } });
  });

  test('a start that died before recording finds the converted file differing from its copy, and never converts it twice', () => {
    put('events.jsonl', `${JSON.stringify({ at: 1_700_000_000, kind: 'deploy' })}\n`);
    migrateWatchFolder(watch);
    rmSync(path('.migrations.json'));
    appendFileSync(path('events.jsonl'), `${JSON.stringify({ at: 1_700_000_005_000, kind: 'secret' })}\n`);
    expect(migrateWatchFolder(watch)).toEqual(ALL);
    expect(lines('events.jsonl')).toEqual([
      { at: 1_700_000_000_000, kind: 'deploy' },
      { at: 1_700_000_005_000, kind: 'secret' },
    ]);
  });

  test('a converted json file is not converted again when its record was lost', () => {
    put('containers.json', { at: 1_700_000_000 });
    migrateWatchFolder(watch);
    put('containers.json', { at: 1_700_000_009_000 });
    rmSync(path('.migrations.json'));
    migrateWatchFolder(watch);
    expect(get('containers.json')).toEqual({ at: 1_700_000_009_000 });
  });

  test('the old file is kept as it was in .pre-ms', () => {
    const original = { at: 1_700_000_000, items: [], stacks: [] };
    put('containers.json', original);
    migrateWatchFolder(watch);
    expect(JSON.parse(readFileSync(path('.pre-ms/containers.json'), 'utf8')) as unknown).toEqual(original);
  });

  test('a record from another migration (the jobs one) is kept', () => {
    put('.migrations.json', { 'jobs-queue': 1 });
    migrateWatchFolder(watch);
    const record = get('.migrations.json') as Record<string, unknown>;
    expect(record['jobs-queue']).toBe(1);
    expect(typeof record['ms-events']).toBe('number');
  });
});
