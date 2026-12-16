// What changed is written once the work that changed it ends, not on a timer.
import { fresh } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { guarded, later, touched, writeWith } from '#backend/src/features/tasks/index.ts';

beforeEach(fresh);
afterEach(() => {
  writeWith(undefined);
});

const SETTLE_WAIT_MS = 120; // past the writer's settle time

test('several changes at once are written once', async () => {
  let writes = 0;
  writeWith(() => {
    writes += 1;
    return Promise.resolve();
  });
  touched();
  touched();
  await guarded('one', () => {});
  await guarded('two', () => {});
  expect(writes).toBe(0);
  await Bun.sleep(SETTLE_WAIT_MS);
  expect(writes).toBe(1);
});

test('nothing is written when nothing changed', async () => {
  let writes = 0;
  writeWith(() => {
    writes += 1;
    return Promise.resolve();
  });
  await Bun.sleep(SETTLE_WAIT_MS);
  expect(writes).toBe(0);
});

test('work that fails, and work started in the background, are written too', async () => {
  let writes = 0;
  writeWith(() => {
    writes += 1;
    return Promise.resolve();
  });
  await guarded('fails', () => {
    throw new Error('nope');
  });
  await Bun.sleep(SETTLE_WAIT_MS);
  expect(writes).toBe(1);
  later('background', () => {});
  await Bun.sleep(SETTLE_WAIT_MS);
  expect(writes).toBe(2);
});

test('a writer that fails does not stop the next write', async () => {
  let writes = 0;
  writeWith(() => {
    writes += 1;
    return Promise.reject(new Error('disk'));
  });
  touched();
  await Bun.sleep(SETTLE_WAIT_MS);
  touched();
  await Bun.sleep(SETTLE_WAIT_MS);
  expect(writes).toBe(2);
});
