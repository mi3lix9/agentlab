// `agentctl address`: the machine's short tailnet name, which links use in place of its full MagicDNS name.
import { hubUrls } from '@agentlab/platform/cluster';
import { LABEL } from '@agentlab/core/name-rules';
import { Context, Effect, Layer } from 'effect';
import { readFileSync } from 'node:fs';
import { Config, type Cluster, type ConfigApi } from '@/core/config.ts';
import { Needs, Util, type Failed, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import * as tomledit from '@/core/utils/tomledit.ts';
import { ApplyCommand } from '@/features/apply/command.ts';
import type { Applied } from '@/features/apply/index.ts';
import { hostagent } from '@/features/host-agent/index.ts';

type Apply = typeof ApplyCommand.Service;

export interface Addresses {
  short_host: string; // '' when there is none
  set: boolean; // [cluster] short_host names it; otherwise it was found
  full: string;
  hub: string;
  hub_full: string;
  host_agent: string;
}

export interface NetworkAddress {
  // what the addresses are, said and returned
  readonly show: (cfg: Cluster) => Effect.Effect<Addresses>;
  // name: a short name, or "auto" to find it again; then applied
  readonly set: (configPath: string, name: string, dry?: boolean) => Effect.Effect<Applied, Failed | TimeoutExpired>;
}

export class NetworkCommand extends Context.Service<NetworkCommand, NetworkAddress>()(
  'agentlab/network/NetworkCommand',
) {
  static make(util: UtilApi, config: ConfigApi, apply: Apply): NetworkAddress {
    const show = (cfg: Cluster): Effect.Effect<Addresses> =>
      Effect.gen(function* showing() {
        const hub = hubUrls(cfg);
        const out: Addresses = {
          short_host: cfg.short_host,
          set: cfg.short_host_set,
          full: cfg.domain,
          hub: hub.url,
          hub_full: hub.full,
          host_agent: cfg.host_agent.enabled ? hostagent.shortUrl(cfg) : '',
        };
        const how = cfg.short_host_set ? 'set in cluster.toml' : 'found on this machine';
        yield* util.say(
          cfg.short_host
            ? `short name ${cfg.short_host} (${how}) for ${cfg.domain}`
            : `no short name for ${cfg.domain}`,
        );
        yield* util.say(`hub ${hub.url}${hub.full === hub.url ? '' : `  (full name ${hub.full})`}`);
        if (out.host_agent) yield* util.say(`host agent ${out.host_agent}`);
        return out;
      });

    const set = (configPath: string, name: string, dry = false): Effect.Effect<Applied, Failed | TimeoutExpired> =>
      Effect.gen(function* setting() {
        const value = name.trim().toLowerCase();
        if (value !== 'auto' && !LABEL.test(value))
          return yield* new Needs('give one name with no dots, e.g. box, or auto');
        const next = tomledit.setKey(
          yield* Effect.sync(() => readFileSync(configPath, 'utf8')),
          'cluster',
          'short_host',
          value === 'auto' ? '' : value,
        );
        const cfg = yield* config.loads(next);
        yield* util.say(
          cfg.short_host
            ? `short name ${cfg.short_host}`
            : `no short name found for ${cfg.domain}: links use it in full`,
        );
        if (dry) return yield* apply.apply(cfg, configPath, true);
        yield* util.needRoot('agentctl address set');
        yield* util.editKeeping(configPath, next);
        return yield* apply.apply(cfg, configPath);
      });

    return { show, set };
  }

  static layer: Layer.Layer<NetworkCommand, never, Util | Config | ApplyCommand> = Layer.effect(
    NetworkCommand,
    Effect.gen(function* made() {
      return NetworkCommand.of(NetworkCommand.make(yield* Util, yield* Config, yield* ApplyCommand));
    }),
  );
}
