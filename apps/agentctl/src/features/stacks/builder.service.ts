// Setting up agentlab's BuildKit and the environment a build or a check runs in; where its state lives is utils/builder.ts.
import { caps, gb } from '@agentlab/core/storage';
import { BUILDER, BUILDER_VOLUME, POOL_LABEL } from '@agentlab/platform/storage/docker';
import { Context, Effect, Layer } from 'effect';
import { mkdirSync } from 'node:fs';
import type { Cluster } from '@/core/config.ts';
import { sizeBytes, Util, type Failed, type Plan, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import { buildkitd, configDir, inPool, on, state } from './utils/builder.ts';

export interface StacksBuilder {
  // whether apply has made the builder yet: an update builds before it applies, so the first one after the move can't use it
  made(cfg: Cluster): Effect.Effect<boolean>;
  // what a build's or a check's environment adds to use them: each only once it exists; nothing without a pool
  env(cfg: Cluster): Effect.Effect<Record<string, string>>;
  // the process environment with that added
  buildEnv(cfg: Cluster): Effect.Effect<Record<string, string | undefined>>;
  // on apply, once its folder is in the pool: its state volume bound to that folder, its GC at the cache's cap, and the
  // builder made (a new config or folder makes it again; the cache in the pool stays)
  ensure(cfg: Cluster, plan: Plan): Effect.Effect<void, Failed | TimeoutExpired>;
}

export class StacksBuilderService extends Context.Service<StacksBuilderService, StacksBuilder>()(
  'agentlab/stacks/StacksBuilderService',
) {
  static make(util: UtilApi): StacksBuilder {
    const made = (cfg: Cluster): Effect.Effect<boolean> => util.exists(`${configDir(cfg)}/instances/${BUILDER}`);

    const env = (cfg: Cluster): Effect.Effect<Record<string, string>> =>
      Effect.gen(function* environment() {
        if (!on(cfg)) return {};
        const volumes = inPool(cfg, 'volumes');
        return {
          ...((yield* made(cfg)) ? { BUILDX_CONFIG: configDir(cfg), BUILDX_BUILDER: BUILDER } : {}),
          ...((yield* util.exists(volumes)) ? { AGENTLAB_CHECK_VOLUMES: volumes } : {}),
        };
      });

    const buildEnv = (cfg: Cluster): Effect.Effect<Record<string, string | undefined>> =>
      Effect.map(env(cfg), (added) => ({ ...process.env, ...added }));

    const ensure = (cfg: Cluster, plan: Plan): Effect.Effect<void, Failed | TimeoutExpired> =>
      Effect.gen(function* ensuring() {
        const dir = state(cfg);
        if (!on(cfg) || !(yield* util.exists(dir))) return;
        const cap = caps(sizeBytes(cfg.storage.budget))['build-cache'];
        const toml = `${configDir(cfg)}/buildkitd.toml`;
        const text = buildkitd(cap);
        const e = yield* buildEnv(cfg);
        const [rc, device] = yield* util.run(
          ['docker', 'volume', 'inspect', '-f', '{{index .Options "device"}}', BUILDER_VOLUME],
          { check: false },
        );
        const bound = rc === 0 && device.trim() === dir;
        const exists = (yield* util.run(['docker', 'buildx', 'inspect', BUILDER], { check: false, env: e }))[0] === 0;
        if (bound && exists && !(yield* util.differs(toml, text))) return;
        yield* plan.change(
          `set up agentlab's BuildKit: its build cache in the agents' pool (${dir}), kept to ${gb(cap)}`,
          null,
          Effect.gen(function* setup() {
            yield* Effect.sync(() => {
              mkdirSync(configDir(cfg), { recursive: true, mode: 0o700 });
            });
            yield* util.writeAtomic(toml, text);
            if (exists) yield* util.run(['docker', 'buildx', 'rm', '--keep-state', BUILDER], { check: false, env: e });
            if (!bound) {
              // Docker's store, not the pool
              if (rc === 0) yield* util.run(['docker', 'volume', 'rm', '-f', BUILDER_VOLUME], { check: false });
              yield* util.run([
                'docker',
                'volume',
                'create',
                '--label',
                `${POOL_LABEL}=1`,
                '--opt',
                'type=none',
                '--opt',
                'o=bind',
                '--opt',
                `device=${dir}`,
                BUILDER_VOLUME,
              ]);
            }
            yield* util.run(
              [
                'docker',
                'buildx',
                'create',
                '--name',
                BUILDER,
                '--driver',
                'docker-container',
                '--driver-opt',
                'default-load=true',
                '--buildkitd-config',
                toml,
              ],
              { env: e },
            );
          }),
        );
      });

    return { made, env, buildEnv, ensure };
  }

  static layer: Layer.Layer<StacksBuilderService, never, Util> = Layer.effect(
    StacksBuilderService,
    Effect.gen(function* made() {
      return StacksBuilderService.of(StacksBuilderService.make(yield* Util));
    }),
  );
}
