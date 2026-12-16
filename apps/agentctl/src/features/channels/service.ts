// A person's channels service as the host reaches it: its address on their channels network, and what the host asks of it.
import { invoke } from '@agentlab/core';
import { channels as api, CHANNELS_PORT } from '@agentlab/core/channels';
import type { ClusterChannel } from '@agentlab/platform/cluster';
import { Context, Effect, Layer } from 'effect';
import { join } from 'node:path';
import type { Cluster } from '@/core/config.ts';
import { Failed, Util, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import { channels, StacksDeployService, type StacksDeploy } from '@/features/stacks/index.ts';
import type { Event } from './utils/channels.ts';

export interface Channels {
  // the person's channels service as the host reaches it (its address on their channels network), or '' when it is down
  readonly serviceBase: (cfg: Cluster, who: string) => Effect.Effect<string, Failed | TimeoutExpired>;
  // the service drops the channel first (a WhatsApp one logs its device out while its bridge still runs); when it
  // does not, that is said and it stops with its stack
  readonly drop: (cfg: Cluster, c: ClusterChannel, base: string) => Effect.Effect<void>;
  // pause, resume or restart a channel: its person's service does it now (nothing in the cluster changes)
  readonly control: (cfg: Cluster, c: ClusterChannel, base: string, event: Event) => Effect.Effect<string, Failed>;
}

export class ChannelsService extends Context.Service<ChannelsService, Channels>()('agentlab/channels/ChannelsService') {
  static make(util: UtilApi, deploy: StacksDeploy): Channels {
    // the key the person's service takes its orders with
    const controlKey = (cfg: Cluster, who: string): Effect.Effect<string> =>
      Effect.map(util.readText(join(channels.keysDir(cfg, who), 'control.key')), (text) => (text ?? '').trim());

    const serviceBase = (cfg: Cluster, who: string): Effect.Effect<string, Failed | TimeoutExpired> =>
      Effect.gen(function* finding() {
        const cid = (yield* deploy.containers(cfg, channels.stackName(who), 'channels'))[0];
        if (!cid) return '';
        const net = channels.networkOf(who);
        const [rc, out] = yield* util.run(
          ['docker', 'inspect', '-f', `{{(index .NetworkSettings.Networks "${net}").IPAddress}}`, cid],
          { check: false },
        );
        const ip = out.trim();
        return rc === 0 && ip && ip !== '<no value>' ? `http://${ip}:${CHANNELS_PORT}` : '';
      });

    return {
      serviceBase,
      drop: (cfg, c, base) =>
        Effect.gen(function* dropping() {
          const rest = cfg.channels.filter((x) => x.owner === c.owner && x.id !== c.id).map(channels.serviceChannel);
          const control = yield* controlKey(cfg, c.owner);
          yield* Effect.tryPromise({
            try: () =>
              invoke(
                api.apply,
                { channels: rest },
                { base, headers: { authorization: `Bearer ${control}` }, timeoutMs: 30_000 },
              ),
            catch: (error) => error as Error,
          }).pipe(
            Effect.catch((error) =>
              util.warn(`the channels service did not drop ${c.id} itself (${error.message}); it stops with its stack`),
            ),
          );
        }),
      control: (cfg, c, base, event) =>
        Effect.gen(function* controlling() {
          const key = yield* controlKey(cfg, c.owner);
          const out = yield* Effect.tryPromise({
            try: () =>
              invoke(
                api.control,
                { channel: c.id, event },
                { base, headers: { authorization: `Bearer ${key}` }, timeoutMs: 30_000 },
              ),
            catch: (error) =>
              new Failed(`the channels service did not ${event.toLowerCase()} ${c.id}: ${(error as Error).message}`),
          });
          return out.state;
        }),
    };
  }

  static layer: Layer.Layer<ChannelsService, never, Util | StacksDeployService> = Layer.effect(
    ChannelsService,
    Effect.gen(function* made() {
      return ChannelsService.of(ChannelsService.make(yield* Util, yield* StacksDeployService));
    }),
  );
}
