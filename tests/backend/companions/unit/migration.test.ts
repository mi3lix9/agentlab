import { fresh } from '#tests/backend/support/companion/harness.ts';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { MigrationFailed } from '#backend/src/core/errors.ts';
import type { Step } from '#backend/src/features/companions/index.ts';
import { COMP } from '#tests/backend/support/companion/env.ts';
import { STEPS, backupDir, migrate } from '#tests/backend/support/companion/migration.ts';

let n = 0;
let name = (s: string): string => s;

beforeEach(async () => {
  await fresh();
  n += 1;
  const run = n;
  name = (s) => `test-${run}-${s}`; // each test's steps are new to companion.db's meta rows
});

// A step that records itself and carries over `count` items (or fails while `fail()` says so).
function step(label: string, order: string[], count = 1, fail = (): boolean => false): Step {
  return {
    name: name(label),
    run: Effect.suspend(() => {
      order.push(label);
      return fail() ? Effect.fail(new MigrationFailed({ step: label, why: 'T3 is down' })) : Effect.succeed(count);
    }),
  };
}

test('the first start carries over the review queue, turns, the outbox and the hub asks', () => {
  expect(STEPS.map((s) => s.name)).toEqual(['ts-review-queue', 'ts-turns', 'ts-outbox', 'ts-hub-asks']);
});

test('each step runs once, in order, and records how many items it carried over', async () => {
  const order: string[] = [];
  const steps = [step('a', order, 2), step('b', order, 0)];
  expect(await migrate(steps)).toEqual([name('a'), name('b')]);
  expect(order).toEqual(['a', 'b']);
  expect(COMP.done(name('a'))).toBe(true);
  expect(await migrate(steps)).toEqual([]);
  expect(order).toEqual(['a', 'b']);
});

test('companion.db is copied aside, readable by its owner only, before a step rewrites anything', async () => {
  let seen = false;
  const backup = (): string => join(backupDir(name('backup')), 'companion.db');
  await migrate([
    {
      name: name('backup'),
      run: Effect.sync(() => {
        seen = existsSync(backup());
        return 0;
      }),
    },
  ]);
  expect(seen).toBe(true);
  expect(statSync(backup()).mode & 0o777).toBe(0o600);
});

test('a step that fails stops the start; the next start runs it again and goes on', async () => {
  let down = true;
  const order: string[] = [];
  const steps = [step('first', order), step('second', order, 1, () => down), step('third', order)];
  const failed = await migrate(steps).then(
    () => '',
    (error: unknown) => (error instanceof Error ? error.message : 'not an Error'),
  );
  expect(failed).toBe('T3 is down');
  expect(COMP.done(name('first'))).toBe(true);
  expect(COMP.done(name('second'))).toBe(false);
  down = false;
  expect(await migrate(steps)).toEqual([name('second'), name('third')]);
  expect(order).toEqual(['first', 'second', 'second', 'third']);
});
