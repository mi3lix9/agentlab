// The config as plain functions for tests: load and resolve a cluster.toml over a Util (and the machine's RAM and
// MagicDNS answers, which a test names). Everything else core/config.ts exports comes along, so a test reads
// `config.load(path)` and `config.Cluster` from one place.
import { Effect } from 'effect';
import { Config, liveHost, type ConfigApi, type ConfigHost } from '#agentctl/src/core/config.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';

export * from '#agentctl/src/core/config.ts';

export function plainConfig(host: Partial<ConfigHost> = {}) {
  const util = utilWith();
  // no MagicDNS lookup unless a test names one
  const api = Config.make(util, { ...liveHost(util), tailnetShort: () => '', hostAgentUser: () => '', ...host });
  return {
    load: (...args: Parameters<ConfigApi['load']>) => Effect.runSync(api.load(...args)),
    loads: (...args: Parameters<ConfigApi['loads']>) => Effect.runSync(api.loads(...args)),
    resolve: (...args: Parameters<ConfigApi['resolve']>) => Effect.runSync(api.resolve(...args)),
    saveChannels: (...args: Parameters<ConfigApi['saveChannels']>) => {
      Effect.runSync(api.saveChannels(...args));
    },
    persistSeeds: (...args: Parameters<ConfigApi['persistSeeds']>) => {
      Effect.runSync(api.persistSeeds(...args));
    },
  };
}

export const { load, loads, resolve, saveChannels, persistSeeds } = plainConfig();
