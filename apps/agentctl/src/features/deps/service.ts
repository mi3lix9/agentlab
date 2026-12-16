// What the host's dependency upgrades left in <data>/state/deps: the last run's outcome and the packages held back at a
// version that failed a check.
import { liveHolds } from '@agentlab/platform/releases/held';
import { Context, Effect, Layer } from 'effect';
import { join } from 'node:path';
import type { Cluster } from '@/core/config.ts';
import { isObject, REPO, Util, type UtilApi } from '@/core/util.ts';
import { pins as pinUtils, StacksPinsService, type StacksPins } from '@/features/stacks/index.ts';
import { dir, type Dependencies, type Held } from './utils/deps.ts';

export interface Deps {
  // held.json: upgrades that failed the dependency job's checks, while this release has not reached that version;
  // rolled-back.json: updates that broke a service once deployed and were rolled back (rollout.ts), each holding only
  // while its pin still names that version
  readonly held: (cfg: Cluster, root?: string) => Effect.Effect<Held[]>;
  readonly read: (cfg: Cluster) => Effect.Effect<Dependencies>;
}

export class DepsService extends Context.Service<DepsService, Deps>()('agentlab/deps/DepsService') {
  static make(util: UtilApi, pins: StacksPins): Deps {
    const held = (cfg: Cluster, root = REPO): Effect.Effect<Held[]> =>
      Effect.gen(function* holding() {
        const out: Held[] = [];
        const pinned: Record<string, string> = {};
        const v = yield* pins.versions(root);
        for (const n of pinUtils.IMAGES) pinned[`image:${n}`] = v.images[n];
        for (const n of pinUtils.BUILDS) pinned[`build:${n}`] = v.builds[n];
        const holds = yield* util.loadJson(join(dir(cfg), 'held.json'));
        for (const [name, h] of Object.entries(liveHolds(holds, root))) {
          out.push({ name, version: h.version, check: h.check, at: h.at });
        }
        const rolled = yield* util.loadJson(join(dir(cfg), 'rolled-back.json'));
        if (isObject(rolled)) {
          for (const [name, h] of Object.entries(rolled)) {
            if (!isObject(h)) continue;
            const version = typeof h['version'] === 'string' ? h['version'] : '';
            if (pinned[name] !== version) continue; // a newer pin replaced it
            out.push({
              name,
              version,
              check: typeof h['check'] === 'string' ? h['check'] : '',
              at: typeof h['at'] === 'number' ? h['at'] : 0,
            });
          }
        }
        return out.sort((a, b) => a.name.localeCompare(b.name));
      });

    const read = (cfg: Cluster): Effect.Effect<Dependencies> =>
      Effect.gen(function* reading() {
        const status = yield* util.loadJson(join(dir(cfg), 'status.json'));
        const at = isObject(status) && typeof status['at'] === 'number' ? status['at'] : null;
        const upgraded = isObject(status) && Array.isArray(status['upgraded']) ? status['upgraded'].length : 0;
        return { checked_at: at, upgraded, held: yield* held(cfg) };
      });

    return { held, read };
  }

  static layer: Layer.Layer<DepsService, never, Util | StacksPinsService> = Layer.effect(
    DepsService,
    Effect.gen(function* made() {
      return DepsService.of(DepsService.make(yield* Util, yield* StacksPinsService));
    }),
  );
}
