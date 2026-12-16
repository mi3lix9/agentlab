// What the host agent's processes run with: the environment the agent image's own get from their container, and the
// supervisord.conf that sets it.
import { Context, Effect, Layer } from 'effect';
import type { Cluster } from '@/core/config.ts';
import { StacksBuilderService, type StacksBuilder } from '@/features/stacks/index.ts';
import { HostAgentProbeService, type HostAgentProbe } from './probe.service.ts';
import { environment, supervisord } from './utils/hostagent.ts';

export interface HostAgentEnvironment {
  readonly environment: (cfg: Cluster) => Effect.Effect<Record<string, string>>;
  // the image's supervisord.conf, cut to what the host agent runs: T3, the Accounts app, its queue and the pool
  readonly supervisord: (cfg: Cluster) => Effect.Effect<string>;
}

export class HostAgentEnvironmentService extends Context.Service<HostAgentEnvironmentService, HostAgentEnvironment>()(
  'agentlab/host-agent/HostAgentEnvironmentService',
) {
  static make(probe: HostAgentProbe, builder: StacksBuilder): HostAgentEnvironment {
    const env = (cfg: Cluster): Effect.Effect<Record<string, string>> =>
      Effect.gen(function* environing() {
        const paths = yield* probe.host.paths;
        return environment(cfg, yield* builder.env(cfg), paths.codeIndexCache);
      });
    return {
      environment: env,
      supervisord: (cfg) => Effect.map(env(cfg), (e) => supervisord(cfg, e)),
    };
  }

  static layer: Layer.Layer<HostAgentEnvironmentService, never, HostAgentProbeService | StacksBuilderService> =
    Layer.effect(
      HostAgentEnvironmentService,
      Effect.gen(function* made() {
        return HostAgentEnvironmentService.of(
          HostAgentEnvironmentService.make(yield* HostAgentProbeService, yield* StacksBuilderService),
        );
      }),
    );
}
