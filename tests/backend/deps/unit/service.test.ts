// The hub reads the held updates and the last run of the dependency job through the service.
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer } from 'effect';
import { HostContext } from '#backend/src/core/host-context.ts';
import { DepsService } from '#backend/src/features/deps/index.ts';
import { fakeHost } from '#tests/backend/support/host/helpers.ts';

const data = mkdtempSync(join(tmpdir(), 'deps-service-'));
afterAll(() => {
  rmSync(data, { recursive: true, force: true });
});

test('before the first run nothing is held and there is no last run', async () => {
  const { host } = fakeHost({ data });
  const held = Effect.flatMap(Effect.service(DepsService), (d) => d.held(null)).pipe(
    Effect.provide(DepsService.layer.pipe(Layer.provide(Layer.succeed(HostContext, host)))),
  );
  expect(await Effect.runPromise(held)).toEqual({ held: [], run: null });
});

test('a damaged status file is no last run', async () => {
  const { host } = fakeHost({ data });
  const dir = join(host.paths.state, 'deps');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'status.json'), '{ not json');
  const held = Effect.flatMap(Effect.service(DepsService), (d) => d.held(null)).pipe(
    Effect.provide(DepsService.layer.pipe(Layer.provide(Layer.succeed(HostContext, host)))),
  );
  expect((await Effect.runPromise(held)).run).toBeNull();
});
