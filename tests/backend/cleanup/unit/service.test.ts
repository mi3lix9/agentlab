// The cleanup's service reads its history through its log service: what the janitor recorded in cleanup.json.
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CleanupRun } from '@agentlab/core/host';
import { Effect, Layer } from 'effect';
import { CleanupLayer, CleanupService } from '#backend/src/features/cleanup/index.ts';
import { CleanupLogService } from '#backend/src/features/cleanup/log.service.ts';
import { HostContext } from '#backend/src/core/host-context.ts';
import { fakeHost } from '#tests/backend/support/host/helpers.ts';

const data = mkdtempSync(join(tmpdir(), 'cleanup-service-'));
afterAll(() => {
  rmSync(data, { recursive: true, force: true });
});

const run = (at: number, dry: boolean): CleanupRun => ({ at, took: 1, dry, why: 'by hand', freed: 0, items: [] });

test('the log is empty before the first run, then holds the runs and the last preview', async () => {
  const { host } = fakeHost({ data });
  const log = Effect.flatMap(Effect.service(CleanupService), (c) => c.log).pipe(
    Effect.provide(CleanupLayer.pipe(Layer.provide(Layer.succeed(HostContext, host)))),
  );
  expect(await Effect.runPromise(log)).toEqual({ runs: [], preview: null });
  const store = CleanupLogService.make(host);
  await Effect.runPromise(store.record(run(10, false)));
  await Effect.runPromise(store.record(run(20, true)));
  const seen = await Effect.runPromise(log);
  expect(seen.runs.map((r) => r.at)).toEqual([10]);
  expect(seen.preview?.at).toBe(20);
});
