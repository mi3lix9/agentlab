// What the update asks of the host's watcher over its socket.
import { client } from '@agentlab/core';
import { host } from '@agentlab/core/host';
import { Context, Effect, Layer } from 'effect';
import { hostSocket, type Cluster } from '@/core/config.ts';
import { errorText, Failed } from '@/core/util.ts';

export interface UpdatesHost {
  // the dependency upgrade runs now, as the watcher's schedule would run it; fails when the watcher does not answer
  runDepsUpgrade(cfg: Cluster): Effect.Effect<void, Failed>;
}

export class UpdatesHostService extends Context.Service<UpdatesHostService, UpdatesHost>()(
  'agentlab/updates/UpdatesHostService',
) {
  static make(): UpdatesHost {
    return {
      runDepsUpgrade: (cfg) =>
        Effect.tryPromise({
          try: () =>
            client({ runNow: host.runNow }, { base: 'http://host', unix: hostSocket(cfg), timeoutMs: 10_000 }).runNow({
              name: 'deps-upgrade',
            }),
          catch: (error) => new Failed(errorText(error)),
        }).pipe(Effect.asVoid),
    };
  }

  static layer: Layer.Layer<UpdatesHostService> = Layer.effect(
    UpdatesHostService,
    Effect.sync(() => UpdatesHostService.of(UpdatesHostService.make())),
  );
}
