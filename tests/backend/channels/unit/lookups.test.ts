// SyncLookups: a lookup worker that cannot run is reported once and answers nothing at once, not after the wait.
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { LookupCall } from '@agentlab/core/channels';
import { SyncLookups, Service } from '#backend/src/features/channels/utils/link.ts';

const CALLS: LookupCall[] = [];
let dir = '';
let lookups: SyncLookups | null = null;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'lookups-'));
  writeFileSync(join(dir, 'key'), 'k');
});
afterEach(() => {
  lookups?.close();
  lookups = null;
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function lookupsOn(file: string, logged: string[]): SyncLookups {
  const log = {
    info: () => undefined,
    warn: () => undefined,
    error: (...parts: unknown[]) => logged.push(parts.join(' ')),
  };
  lookups = new SyncLookups(new Service('http://127.0.0.1:1', join(dir, 'key')), log, pathToFileURL(file).href);
  return lookups;
}

test('a worker file that is missing answers nothing at once, and says so once', () => {
  const logged: string[] = [];
  const ask = lookupsOn(join(dir, 'nope.ts'), logged);
  const start = performance.now();
  for (let i = 0; i < 3; i++) expect(ask.ask('c', CALLS)).toEqual([]);
  expect(performance.now() - start).toBeLessThan(500);
  expect(logged).toHaveLength(1);
  expect(logged[0]).toContain('nope.ts');
});

test('a worker that fails to load is remembered as broken: the lookup after its error answers at once', async () => {
  const logged: string[] = [];
  const file = join(dir, 'broken.ts');
  writeFileSync(file, 'throw new Error("boom");');
  const ask = lookupsOn(file, logged);
  ask.ask('c', CALLS); // the failure reaches this thread only once the wait is over
  await Bun.sleep(100);
  expect(logged).toHaveLength(1);
  const start = performance.now();
  expect(ask.ask('c', CALLS)).toEqual([]);
  expect(performance.now() - start).toBeLessThan(500);
  expect(logged).toHaveLength(1);
});
