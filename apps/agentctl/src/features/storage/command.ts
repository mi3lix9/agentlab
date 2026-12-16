// `agentctl storage set`: disk sizes for per-person storage; apply grows or shrinks the disks to match.
import { Context, Effect, Layer } from 'effect';
import { readFileSync } from 'node:fs';
import { Config, type ConfigApi } from '@/core/config.ts';
import { Needs, Util, type UtilApi } from '@/core/util.ts';
import * as tomledit from '@/core/utils/tomledit.ts';
import { ApplyCommand, type Apply } from '@/features/apply/command.ts';

export interface StorageCommandApi {
  // person_size and host_reserve set in the config, then applied (or, on a dry run, what an apply would do)
  setSizes(
    configPath: string,
    personSize?: string | null,
    hostReserve?: string | null,
    dry?: boolean,
  ): ReturnType<Apply['apply']>;
}

export class StorageCommand extends Context.Service<StorageCommand, StorageCommandApi>()(
  'agentlab/storage/StorageCommand',
) {
  static make(util: UtilApi, config: ConfigApi, apply: Apply): StorageCommandApi {
    return {
      setSizes: (configPath, personSize = null, hostReserve = null, dry = false) =>
        Effect.gen(function* setting() {
          const text = yield* Effect.sync(() => readFileSync(configPath, 'utf8'));
          if (personSize === null && hostReserve === null)
            return yield* new Needs('nothing to change: give --person-size and/or --host-reserve');
          let next = text;
          if (personSize !== null) next = tomledit.setKey(next, 'storage', 'person_size', personSize.toLowerCase());
          if (hostReserve !== null) next = tomledit.setKey(next, 'storage', 'host_reserve', hostReserve.toLowerCase());
          const cfg = yield* config.loads(next);
          if (cfg.storage.mode !== 'per-person')
            return yield* new Needs('disk sizes apply to per-person storage ([storage] mode = "per-person")');
          yield* util.say(`person_size ${cfg.storage.person_size}, host_reserve ${cfg.storage.host_reserve}`);
          if (dry) return yield* apply.apply(cfg, configPath, true);
          yield* util.needRoot('agentctl storage set');
          yield* util.editKeeping(configPath, next);
          return yield* apply.apply(cfg, configPath);
        }),
    };
  }

  static layer: Layer.Layer<StorageCommand, never, Util | Config | ApplyCommand> = Layer.effect(
    StorageCommand,
    Effect.gen(function* made() {
      return StorageCommand.of(StorageCommand.make(yield* Util, yield* Config, yield* ApplyCommand));
    }),
  );
}
