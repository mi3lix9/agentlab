// The Linear sync's operations as the rest of the service and its jobs call them: a board's connection, its pull and
// re-sync, a push of one issue, the import of a team.
import { Context, Effect, Layer } from 'effect';
import { LinearKeysService } from './keys.service.ts';
import { LinearPushService, type LinearPushApi } from './push.service.ts';
import { LinearSettingsService, type LinearSettingsApi } from './settings.service.ts';
import { LinearSyncService, type LinearSyncApi } from './sync.service.ts';

export interface LinearOps extends LinearSettingsApi, LinearSyncApi, LinearPushApi {
  readonly hasKey: (board: string) => Effect.Effect<boolean>;
  // a deleted board's key, gone with it
  readonly dropKey: (board: string) => Effect.Effect<void>;
}

export class LinearService extends Context.Service<LinearService, LinearOps>()('agentlab/linear/LinearService') {
  static readonly make = Effect.gen(function* make() {
    const keys = yield* LinearKeysService;
    const settings = yield* LinearSettingsService;
    const sync = yield* LinearSyncService;
    const pushing = yield* LinearPushService;
    return {
      ...settings,
      ...sync,
      ...pushing,
      hasKey: keys.hasKey,
      dropKey: keys.dropKey,
    } satisfies LinearService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(LinearSettingsService.layer, LinearSyncService.layer, LinearPushService.layer)),
  );
}
