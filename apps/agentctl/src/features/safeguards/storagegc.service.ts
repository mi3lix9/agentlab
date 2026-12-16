// What agentlab's Docker keeps (clean) and what a build or an update may add to it (guard, growth).
import { gb, refusal, type Budget } from '@agentlab/core/storage';
import { publicCluster } from '@agentlab/platform/cluster';
import {
  BUILT_DANGLING,
  dockerBytes,
  gcPlan,
  pruneCache,
  prunedBytes,
  type GcPlan,
  type Removal,
  type SystemDf,
} from '@agentlab/platform/storage/docker';
import { buildCache, dockerDf, freshStored, measure, placesOf } from '@agentlab/platform/storage/measure';
import { Context, Effect, Layer } from 'effect';
import type { Cluster } from '@/core/config.ts';
import { Failed, Util, type Plan, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import { measuring } from '@/core/utils/measuring.ts';
import { images } from '@/features/stacks/index.ts';
import { StorageDisksService, type StorageDisks } from '@/features/storage/index.ts';
import { SafeguardsWslhostService, type SafeguardsWslhost } from './wslhost.service.ts';
import { cacheCap, freshBudget, type Cleaned } from './utils/storagegc.ts';

type Failure = Failed | TimeoutExpired;

// What the GC reads from the host
export interface StoragegcHost {
  readonly df: Effect.Effect<SystemDf | null>;
  readonly budget: (cfg: Cluster) => Effect.Effect<Budget>;
  // what the host's watcher measured last
  readonly measured: (cfg: Cluster) => Effect.Effect<Budget | null>;
  readonly cache: (cfg: Cluster, df: SystemDf) => Effect.Effect<{ builder: string; bytes: number }>;
}

export interface SafeguardsStoragegc {
  readonly host: StoragegcHost;
  // agentlab's unused images and volumes removed, the build cache pruned to its cap; never anything else on the host
  readonly clean: (cfg: Cluster, plan: Plan) => Effect.Effect<Cleaned, Failure>;
  // What building `names` adds, about: the images they replace (a new one is about as big), else the build cache's cap.
  readonly growth: (cfg: Cluster, names: readonly images.ImageName[]) => Effect.Effect<number>;
  // Clean first (unless `cleanFirst` is false: nothing is to be built, so there is nothing to make room for), then
  // refuse `what` (a Failed, exit 1) when the budget is at its block level or `adding` bytes would not fit; a dry run
  // only warns. Measuring takes du over every folder kept in the pool and Docker's accounting, tens of seconds on a busy
  // host: the watcher's last measurement decides unless the clean freed something it did not see yet.
  readonly guard: (
    cfg: Cluster,
    plan: Plan,
    what: string,
    adding?: number,
    cleanFirst?: boolean,
  ) => Effect.Effect<void, Failure>;
}

export class SafeguardsStoragegcService extends Context.Service<SafeguardsStoragegcService, SafeguardsStoragegc>()(
  'agentlab/safeguards/SafeguardsStoragegcService',
) {
  static host(util: UtilApi, disks: Pick<StorageDisks, 'budget' | 'stored'>): StoragegcHost {
    const sh = measuring(util);
    return {
      df: Effect.sync(() => dockerDf(sh)),
      budget: (cfg) =>
        Effect.map(disks.stored(cfg), ([agents, at]) =>
          measure(placesOf(publicCluster(cfg)), sh, undefined, freshStored([...agents.values()], at * 1000)),
        ),
      measured: (cfg) => disks.budget(cfg),
      cache: (cfg, df) => Effect.sync(() => buildCache(publicCluster(cfg), df, sh)),
    };
  }

  static make(
    util: UtilApi,
    wsl: Pick<SafeguardsWslhost, 'requestCompaction'>,
    host: StoragegcHost,
  ): SafeguardsStoragegc {
    // The IDs of the untagged images agentlab built.
    const builtDangling: Effect.Effect<Set<string>, Failure> = Effect.gen(function* listing() {
      const ids = new Set<string>();
      for (const cmd of BUILT_DANGLING) {
        const [rc, out] = yield* util.run(cmd, { check: false });
        if (rc === 0) for (const id of out.split('\n')) if (id.trim()) ids.add(id.trim());
      }
      return ids;
    });

    const removeEach = (
      plan: Plan,
      kind: string,
      items: Removal[],
      cmd: (name: string) => string[],
    ): Effect.Effect<Removal[], Failure> =>
      Effect.gen(function* removing() {
        const done: Removal[] = [];
        for (const r of items) {
          const argv = cmd(r.name);
          const what = `remove the unused ${kind} ${r.name} (${gb(r.bytes)})`;
          if (plan.dry) {
            yield* plan.change(what, argv);
            done.push(r);
            continue;
          }
          const [rc, out] = (yield* plan.change(what, null, util.run(argv, { check: false }))) as [number, string];
          if (rc === 0) done.push(r);
          else yield* util.say(`  ${kind} ${r.name} stays: ${out.trim().split('\n').at(-1) ?? ''}`); // taken into use meanwhile
        }
        return done;
      });

    const pruneCacheToCap = (plan: Plan, p: GcPlan, builder: string): Effect.Effect<number, Failure> =>
      Effect.gen(function* pruning() {
        const what = `prune the build cache to its cap of ${gb(p.cacheCap)} (${gb(p.cacheOver)} past it)`;
        if (plan.dry) {
          yield* plan.change(what, pruneCache(p.cacheCap, false, builder));
          return p.cacheOver;
        }
        const freed = yield* plan.change(
          what,
          null,
          Effect.gen(function* running() {
            let [rc, out] = yield* util.run(pruneCache(p.cacheCap, false, builder), { check: false });
            if (rc && out.includes('unknown flag')) {
              [rc, out] = yield* util.run(pruneCache(p.cacheCap, true, builder), { check: false });
            }
            if (rc) {
              yield* util.warn(`the build cache was not pruned: ${out.trim().split('\n').at(-1) ?? `exit ${rc}`}`);
              return 0;
            }
            return prunedBytes(out) || p.cacheOver;
          }),
        );
        return typeof freed === 'number' ? freed : 0;
      });

    const clean = (cfg: Cluster, plan: Plan): Effect.Effect<Cleaned, Failure> =>
      Effect.gen(function* cleaning() {
        const df = yield* host.df;
        if (!df) {
          yield* util.warn('docker system df did not answer: Docker was not cleaned');
          return { images: [], volumes: [], build_cache: 0, freed: 0 };
        }
        const cached = yield* host.cache(cfg, df);
        const p = gcPlan(df, cacheCap(cfg), yield* builtDangling, cached.bytes);
        const gone = yield* removeEach(plan, 'image', p.images, (name) => ['docker', 'rmi', name]);
        const volumes = yield* removeEach(plan, 'volume', p.volumes, (name) => ['docker', 'volume', 'rm', name]);
        const cache = p.cacheOver ? yield* pruneCacheToCap(plan, p, cached.builder) : 0;
        const freed = [...gone, ...volumes].reduce((n, r) => n + r.bytes, cache);
        if (gone.length || volumes.length || cache) {
          yield* util.say(`  Docker: ${plan.dry ? 'would free' : 'freed'} about ${gb(freed)}`);
        } else {
          yield* util.say(`  Docker: nothing of agentlab's to clean (build cache within its ${gb(p.cacheCap)})`);
        }
        if (!plan.dry && (yield* wsl.requestCompaction(cfg, freed, 'Docker clean'))) {
          yield* util.say(`  the WSL disk is compacted at ${cfg.wsl.compact_time}, so Windows gets the space back`);
        }
        return { images: gone, volumes, build_cache: cache, freed };
      });

    const growth = (cfg: Cluster, names: readonly images.ImageName[]): Effect.Effect<number> =>
      Effect.gen(function* growing() {
        if (!names.length) return 0;
        // an image that holds only its runtime is replaced by a new one under :runtime; before its first one, the :latest it
        // came from (code inside) is about as big
        const refs = new Set(names.flatMap((n) => [images.ref(cfg, n), `agentlab/${n}:latest`]));
        const rows = ((yield* host.df)?.Images ?? []).filter((i) => refs.has(`${i.Repository}:${i.Tag}`));
        return rows.reduce((n, i) => n + dockerBytes(i.UniqueSize), 0) || cacheCap(cfg);
      });

    const guard = (
      cfg: Cluster,
      plan: Plan,
      what: string,
      adding = 0,
      cleanFirst = true,
    ): Effect.Effect<void, Failure> =>
      Effect.gen(function* guarding() {
        const freed = cleanFirst ? (yield* clean(cfg, plan)).freed : 0;
        const known = freed ? null : freshBudget(yield* host.measured(cfg), yield* util.now);
        const why = refusal(known ?? (yield* host.budget(cfg)), what, adding);
        if (!why) return;
        if (plan.dry) yield* util.warn(why);
        else return yield* new Failed(why);
      });

    return { host, clean, growth, guard };
  }

  static layer: Layer.Layer<SafeguardsStoragegcService, never, Util | SafeguardsWslhostService | StorageDisksService> =
    Layer.effect(
      SafeguardsStoragegcService,
      Effect.gen(function* made() {
        const util = yield* Util;
        const wsl = yield* SafeguardsWslhostService;
        const disks = yield* StorageDisksService;
        return SafeguardsStoragegcService.of(
          SafeguardsStoragegcService.make(util, wsl, SafeguardsStoragegcService.host(util, disks)),
        );
      }),
    );
}
