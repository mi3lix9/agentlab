// The watcher's sensing loops: they run until interrupted, and each pass leaves the checks' state on disk.
import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Fiber } from 'effect';
import { JobsLoopService, type HostQueues } from '#backend/src/features/jobs/index.ts';
import { watchRuntime } from '#backend/src/entry/host.ts';
import { fakeHost } from '#tests/backend/support/host/helpers.ts';

const noQueues = { host: {}, 'host-requests': {}, 'host-chores': {}, 'host-network': {} } as unknown as HostQueues;
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

test('the loops run a first pass at once, and stop when interrupted', async () => {
  const data = mkdtempSync(join(tmpdir(), 'loop-'));
  dirs.push(data);
  const fake = fakeHost({ data });
  const services = watchRuntime(fake.host, noQueues, () => Promise.resolve());
  const loops = services.runFork(Effect.flatMap(Effect.service(JobsLoopService), (loop) => loop.watch));
  const state = join(fake.host.paths.watch, 'state.json');
  for (let i = 0; i < 100 && !existsSync(state); i++) await Bun.sleep(50);
  expect(existsSync(state)).toBe(true);
  await Effect.runPromise(Fiber.interrupt(loops));
  expect(loops.pollUnsafe()).toBeDefined(); // ended
  await services.dispose();
});
