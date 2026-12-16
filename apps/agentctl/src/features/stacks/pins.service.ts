// Reading versions.json and the rolled-back holds, and keeping the holds: the rules over them are utils/pins.ts.
import type { Hold } from '@agentlab/platform/releases';
import { Context, Effect, Layer } from 'effect';
import { join } from 'node:path';
import type { Cluster } from '@/core/config.ts';
import { REPO, Util, type UtilApi } from '@/core/util.ts';
import {
  buildsOf,
  imagesOf,
  keptHolds,
  parseHolds,
  parseVersions,
  pinnedAs,
  rolledBackPath,
  withHold,
  type BuildPin,
  type PinnedImage,
  type Versions,
} from './utils/pins.ts';

export interface StacksPins {
  // the pins in <root>/versions.json (read once per root)
  versions(root?: string): Effect.Effect<Versions>;
  // the holds in <data>/state/deps/rolled-back.json
  rolledBack(cfg: Cluster): Effect.Effect<Record<string, Hold>>;
  // hold `version` of `key` (image:<name> or build:<name>) back: `previous` runs while the pin still names it
  holdBack(
    cfg: Cluster,
    key: string,
    version: string,
    previous: string,
    check: string,
    log: string,
  ): Effect.Effect<void>;
  // drop the holds a newer pin has replaced, and the build holds made by a build that only died on its way
  pruneRolledBack(cfg: Cluster): Effect.Effect<void>;
  // the image a stack runs for `name`
  image(cfg: Cluster, name: PinnedImage): Effect.Effect<string>;
  // every pinned image as a stack runs it
  images(cfg: Cluster): Effect.Effect<Record<PinnedImage, string>>;
  // what the agent image is built from
  builds(cfg: Cluster): Effect.Effect<Record<BuildPin, string>>;
  // which pinned image an image reference is of (same registry and repository), if any
  pinOf(ref: string): Effect.Effect<PinnedImage | undefined>;
}

export class StacksPinsService extends Context.Service<StacksPinsService, StacksPins>()(
  'agentlab/stacks/StacksPinsService',
) {
  static make(util: UtilApi): StacksPins {
    const seen = new Map<string, Versions>();

    const versions = (root = REPO): Effect.Effect<Versions> =>
      Effect.gen(function* reading() {
        const known = seen.get(root);
        if (known) return known;
        const text = yield* util.readText(join(root, 'versions.json'));
        const parsed = yield* Effect.sync(() => parseVersions(root, text));
        seen.set(root, parsed);
        return parsed;
      });

    const rolledBack = (cfg: Cluster): Effect.Effect<Record<string, Hold>> =>
      Effect.map(util.loadJson(rolledBackPath(cfg)), parseHolds);

    const images = (cfg: Cluster): Effect.Effect<Record<PinnedImage, string>> =>
      Effect.gen(function* pinned() {
        return imagesOf(yield* rolledBack(cfg), yield* versions());
      });

    return {
      versions,
      rolledBack,
      holdBack: (cfg, key, version, previous, check, log) =>
        Effect.gen(function* holding() {
          const all = yield* rolledBack(cfg);
          const at = Math.round((yield* util.now) * 1000);
          yield* util.writeJson(rolledBackPath(cfg), withHold(all, key, version, previous, check, log, at), 2);
        }),
      pruneRolledBack: (cfg) =>
        Effect.gen(function* pruning() {
          const all = yield* rolledBack(cfg);
          const kept = keptHolds(all, yield* versions());
          if (Object.keys(kept).length !== Object.keys(all).length) yield* util.writeJson(rolledBackPath(cfg), kept, 2);
        }),
      image: (cfg, name) => Effect.map(images(cfg), (all) => all[name]),
      images,
      builds: (cfg) =>
        Effect.gen(function* building() {
          return buildsOf(yield* rolledBack(cfg), yield* versions());
        }),
      pinOf: (ref) => Effect.map(versions(), (v) => pinnedAs(ref, v.images)),
    };
  }

  static layer: Layer.Layer<StacksPinsService, never, Util> = Layer.effect(
    StacksPinsService,
    Effect.gen(function* made() {
      return StacksPinsService.of(StacksPinsService.make(yield* Util));
    }),
  );
}
