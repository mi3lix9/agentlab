import { describe, expect, test } from 'bun:test';
import { usageFromFile, usageToFile } from '#backend/src/features/storage/utils/usage-file.ts';

const FILE = {
  at: 1_700_000_000.5,
  scan: { at: 1_699_999_000, took: 41, stored: true, items: [{ agent: 'a', path: '', bytes: 1_700_000_000 }] },
  budget: { at: 1_699_999_880, budget: 100e9, used: 96e9, pct: 96 },
  pool: { size: 512e9, used: 140e9, avail: 372e9, converted: 1_699_990_000 },
  disks: { 'sara-example-com': { size: 60e9, used: 5e9, avail: 55e9, converted: 1_699_980_000 } },
  images: [{ person: 'sara-example-com', real: 2e10, size: 6e10, changed: 1_699_000_000, used: true }],
  converts: { pool: { at: 1_699_970_000, disk: 'pool' } },
};

describe('usage.json: seconds on disk, ms in the host', () => {
  test('reading makes every time ms and leaves sizes alone', () => {
    expect(usageFromFile(FILE)).toEqual({
      ...FILE,
      at: 1_700_000_000_500,
      scan: { ...FILE.scan, at: 1_699_999_000_000, took: 41_000 },
      budget: { ...FILE.budget, at: 1_699_999_880_000 },
      pool: { ...FILE.pool, converted: 1_699_990_000_000 },
      disks: { 'sara-example-com': { ...FILE.disks['sara-example-com'], converted: 1_699_980_000_000 } },
      images: [{ ...FILE.images[0], changed: 1_699_000_000_000 }],
      converts: { pool: { at: 1_699_970_000_000, disk: 'pool' } },
    } as never);
  });

  test('writing is the way back: the same file', () => {
    expect(usageToFile(usageFromFile(FILE) ?? {})).toEqual(FILE as never);
  });

  test('what is not an object is no usage; a missing time stays missing', () => {
    expect(usageFromFile(null)).toBeUndefined();
    expect(usageFromFile([])).toBeUndefined();
    expect(usageFromFile({ pool: null, disks: {} })).toEqual({ pool: null, disks: {} } as never);
  });
});
