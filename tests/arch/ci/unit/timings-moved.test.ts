import { expect, test } from 'bun:test';
import { carried, renames } from '#scripts/ci/timings-moved.ts';

test("git's renames read as old and new paths; other changes are left out", () => {
  const diff = [
    'R100\tapps/hub/test/routes.test.ts\ttests/hub/app/unit/routes.test.ts',
    'M\tapps/hub/src/main.ts',
    'R087\tapps/gate/test/gate.test.ts\ttests/gate/sessions/unit/gate.test.ts',
    '',
  ].join('\n');
  expect(renames(diff)).toEqual([
    ['apps/hub/test/routes.test.ts', 'tests/hub/app/unit/routes.test.ts'],
    ['apps/gate/test/gate.test.ts', 'tests/gate/sessions/unit/gate.test.ts'],
  ]);
});

test('a moved file keeps its time; a new path already measured keeps its own, an unmeasured one gets none', () => {
  const timings = {
    version: 1 as const,
    files: { 'apps/a/x.test.ts': 900, 'tests/b/y.test.ts': 5, 'old/y.test.ts': 70 },
  };
  const moves: [string, string][] = [
    ['apps/a/x.test.ts', 'tests/a/f/unit/x.test.ts'],
    ['old/y.test.ts', 'tests/b/y.test.ts'],
    ['apps/never/z.test.ts', 'tests/never/f/unit/z.test.ts'],
  ];
  expect(carried(timings, moves).files).toEqual({
    'apps/a/x.test.ts': 900,
    'tests/b/y.test.ts': 5,
    'old/y.test.ts': 70,
    'tests/a/f/unit/x.test.ts': 900,
  });
});
