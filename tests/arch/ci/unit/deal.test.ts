import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { byWeight, finishedIn, inheritedWeight, lintWeights, pathsOf, unitsOf } from '#scripts/ci/deal.ts';

const times = {
  version: 1 as const,
  ms: { 'apps/hub': 2300, 'apps/accounts': 2200, scripts: 700, 'packages/log': 900 },
};

test('every path lands in exactly one shard, the heavy ones apart, a path not measured weighed as the median', () => {
  const paths = ['apps/hub/', 'apps/accounts/', 'scripts/', 'packages/log/', 'packages/new/'];
  const shards = byWeight(paths, lintWeights(times), 3);
  expect(shards.flat().toSorted()).toEqual(paths.toSorted());
  expect(shards.find((s) => s.includes('apps/hub/'))).not.toContain('apps/accounts/');
  // the new path weighs the median (1.5 s), as much as accounts: a shard of its own too
  for (const heavy of ['apps/hub/', 'apps/accounts/'])
    expect(shards.find((s) => s.includes('packages/new/'))).not.toContain(heavy);
});

test("a lint weight is a path's time less the fastest's, the start every run pays once", () => {
  const weight = lintWeights(times);
  expect([weight('apps/hub/'), weight('apps/hub'), weight('scripts/'), weight('apps/none/')]).toEqual([
    1600,
    1600,
    1,
    undefined,
  ]);
});

test("oxlint's own time, in seconds or milliseconds", () => {
  expect(finishedIn('Found 0 warnings and 0 errors.\nFinished in 3.3s on 102 files with 380 rules')).toBe(3300);
  expect(finishedIn('Finished in 894ms on 4 files')).toBe(894);
  expect(finishedIn('no time')).toBeUndefined();
});

describe('a big folder is dealt in pieces', () => {
  let root = '';
  const write = (path: string) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), '');
  };
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'deal-'));
    for (let i = 0; i < 14; i++) write(`big/src/f${String(i).padStart(2, '0')}.ts`);
    for (let i = 0; i < 3; i++) write(`big/src/inner/g${i}.ts`);
    write('small/a.ts');
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('its folders and its loose files in chunks, every file in exactly one piece; a small folder stays whole', () => {
    const big = join(root, 'big');
    const units = unitsOf(big, 10);
    expect(units).toEqual([`${big}/src/inner`, `${big}/src/*.ts`, `${big}/src/*.ts:2`]);
    const files = units.flatMap(pathsOf);
    expect(files.length).toBe(15);
    expect(new Set(files).size).toBe(15);
    expect(unitsOf(join(root, 'small'), 10)).toEqual([join(root, 'small')]);
  });
});

test("a piece not measured weighs its files' share of the nearest measured folder up", () => {
  const files = (path: string) => ({ 'apps/hub': 40, 'apps/hub/src/store': 10, 'apps/hub/src': 40 })[path] ?? 0;
  const weight = inheritedWeight((unit) => ({ 'apps/hub': 4000, 'apps/hub/src/db': 700 })[unit], files);
  expect(weight('apps/hub/src/store')).toBe(1000);
  expect(weight('apps/hub/src/db')).toBe(700);
  expect(weight('apps/none/src')).toBeUndefined();
});
