import { expect, test } from 'bun:test';
import { deal, key, timings } from '#scripts/ci/e2e-shard.ts';

const line = (project: string, at: number, title: string) => `[${project}] › app.spec.ts:${at}:1 › ${title}`;

test("a test's key drops its line and column, which move as the spec is edited", () => {
  expect(key('  [phone-dark] › app.spec.ts:1401:3 › at 320: a title with: colons @phone')).toBe(
    '[phone-dark] › app.spec.ts › at 320: a title with: colons @phone',
  );
});

test('a test keeps its measured time when its spec moves to another folder', () => {
  const moved = '[phone-light] › app/e2e/shell.spec.ts:274:3 › a tap is handled @phone';
  expect(key(moved)).toBe('[phone-light] › shell.spec.ts › a tap is handled @phone');
  const shards = deal(
    [moved, line('dark', 1, 'a'), line('dark', 2, 'b')],
    {
      '[phone-light] › e2e/shell.spec.ts › a tap is handled @phone': 30_000,
      [key(line('dark', 1, 'a'))]: 1000,
      [key(line('dark', 2, 'b'))]: 1000,
    },
    2,
  );
  expect(shards.find((s) => s.includes(moved))).toEqual([moved]);
});

test('every test lands in exactly one shard, new tests too', () => {
  const tests = Array.from({ length: 23 }, (_, i) => line('dark', i + 1, `t${i}`));
  const shards = deal(tests, { [key(tests[0] ?? '')]: 30_000 }, 5);
  expect(shards.flat().toSorted()).toEqual(tests.toSorted());
  expect(new Set(shards.flat()).size).toBe(tests.length);
});

test('the long tests are spread over the shards, not put side by side', () => {
  const long = ['a', 'b', 'c', 'd'].map((t, i) => line('phone-dark', i + 1, t));
  const short = Array.from({ length: 8 }, (_, i) => line('dark', i + 10, `s${i}`));
  const times = Object.fromEntries([
    ...long.map((t) => [key(t), 30_000]),
    ...short.map((t) => [key(t), 2000]),
  ]) as Record<string, number>;
  const shards = deal([...long, ...short], times, 4);
  for (const shard of shards) expect(shard.filter((t) => long.includes(t))).toHaveLength(1);
});

test('on four workers a shard with a long test gets less beside it, as that test may start last', () => {
  const long = line('phone-webkit', 1, 'long');
  const short = Array.from({ length: 12 }, (_, i) => line('dark', i + 10, `s${i}`));
  const times = Object.fromEntries([[key(long), 30_000], ...short.map((t) => [key(t), 4000])]) as Record<
    string,
    number
  >;
  // one worker: the totals even out (30 + 2 × 4 against 10 × 4); four: the long test's share is its wall time
  expect(deal([long, ...short], times, 2).map((s) => s.length)).toEqual([3, 10]);
  const [withLong = [], other = []] = deal([long, ...short], times, 2, 4);
  expect(withLong).toContain(long);
  expect(withLong.length).toBeLessThan(other.length);
});

test("a report's times are keyed as the list names its tests, describes included", () => {
  const report = {
    suites: [
      {
        title: 'app.spec.ts',
        file: 'app.spec.ts',
        specs: [{ title: 'top', file: 'app.spec.ts', tests: [{ projectName: 'dark', results: [{ duration: 1200 }] }] }],
        suites: [
          {
            title: 'group',
            file: 'app.spec.ts',
            specs: [
              { title: 'inner', file: 'app.spec.ts', tests: [{ projectName: 'light', results: [{ duration: 900 }] }] },
            ],
          },
        ],
      },
    ],
  };
  expect(timings(report)).toEqual({
    '[dark] › app.spec.ts › top': 1200,
    '[light] › app.spec.ts › group › inner': 900,
  });
  expect(key('[light] › app.spec.ts:40:3 › group › inner')).toBe('[light] › app.spec.ts › group › inner');
});
