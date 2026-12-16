// The cleanup's history, cleanup.json in the watcher's folder: what the hub's Cleanup page shows. This is the file's
// one reader and writer.
import type { CleanupLog, CleanupRun } from '@agentlab/core/host';
import { Context, Effect, Layer } from 'effect';
import { HostContext, type Host } from '@/core/host-context.ts';
import { LOG, parsed, withRun } from './utils/log.ts';

export interface CleanupLogApi {
  readonly read: Effect.Effect<CleanupLog>;
  readonly record: (run: CleanupRun) => Effect.Effect<void>;
}

export class CleanupLogService extends Context.Service<CleanupLogService, CleanupLogApi>()(
  'agentlab/cleanup/CleanupLogService',
) {
  static make(host: Host): CleanupLogApi {
    const read = Effect.sync(() => parsed(host.store.load(LOG)));
    return {
      read,
      record: (run) =>
        Effect.gen(function* recording() {
          host.store.dump(LOG, withRun(yield* read, run));
        }),
    };
  }

  static readonly layer: Layer.Layer<CleanupLogService, never, HostContext> = Layer.effect(
    CleanupLogService,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      return CleanupLogService.of(CleanupLogService.make(host));
    }),
  );
}
