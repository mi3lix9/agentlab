// The throttle's two services: the broker serves until it is stopped, and the agent's end runs a command on the local
// check when no broker is alive.
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Fiber, Layer } from 'effect';
import { HostContext } from '#backend/src/core/host-context.ts';
import { ThrottleRunService, ThrottleService } from '#backend/src/features/throttle/index.ts';
import { fakeHost } from '#tests/backend/support/host/helpers.ts';

const data = mkdtempSync(join(tmpdir(), 'throttle-service-'));
afterAll(() => {
  rmSync(data, { recursive: true, force: true });
});

test('the broker serves until it is interrupted', async () => {
  const { host } = fakeHost({ data });
  const serving = Effect.flatMap(Effect.service(ThrottleService), (t) => t.serve).pipe(
    Effect.provide(ThrottleService.layer.pipe(Layer.provide(Layer.succeed(HostContext, host)))),
  );
  const fiber = Effect.runFork(serving);
  await Bun.sleep(100);
  await Effect.runPromise(Fiber.interrupt(fiber));
});

test('the agent runs the command and ends as it ended, with no broker to ask', async () => {
  const spool = join(data, 'spool');
  mkdirSync(spool, { recursive: true });
  const options = {
    spool,
    cwd: data,
    cgroup: join(data, 'no-cgroup'), // unknown: as good as unlimited
    proc: '/proc',
    now: () => Date.now(),
    sleep: (ms: number) => Effect.sleep(Math.min(ms, 20)),
  };
  const run = (argv: string[]) =>
    Effect.runPromise(
      Effect.flatMap(Effect.service(ThrottleRunService), (t) => t.run(argv)).pipe(
        Effect.provide(ThrottleRunService.layer(options)),
      ),
    );
  expect(await run(['sh', 'sh', '-c', 'exit 0'])).toBe(0);
  expect(await run(['sh', 'sh', '-c', 'exit 3'])).toBe(3);
});
