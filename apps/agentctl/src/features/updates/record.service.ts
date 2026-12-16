// state/update.json: the last update's outcome, which the update writes and status and doctor read.
import { Context, Effect, Layer } from 'effect';
import type { Cluster } from '@/core/config.ts';
import { stamp, Util, type UtilApi } from '@/core/util.ts';
import { statePath, type UpdateRecord } from './utils/update.ts';

export interface UpdatesRecords {
  // the last update's outcome; empty before the first
  last(cfg: Cluster): Effect.Effect<UpdateRecord>;
  // write an outcome, stamped now
  record(cfg: Cluster, result: UpdateRecord): Effect.Effect<UpdateRecord>;
}

export class UpdatesRecordsService extends Context.Service<UpdatesRecordsService, UpdatesRecords>()(
  'agentlab/updates/UpdatesRecordsService',
) {
  static make(util: UtilApi): UpdatesRecords {
    return {
      last: (cfg) => util.loadObject(statePath(cfg)),
      record: (cfg, result) =>
        Effect.gen(function* recording() {
          const out = { ...result, at: stamp() };
          yield* util.writeJson(statePath(cfg), out, 2);
          return out;
        }),
    };
  }

  static layer: Layer.Layer<UpdatesRecordsService, never, Util> = Layer.effect(
    UpdatesRecordsService,
    Effect.gen(function* made() {
      return UpdatesRecordsService.of(UpdatesRecordsService.make(yield* Util));
    }),
  );
}
