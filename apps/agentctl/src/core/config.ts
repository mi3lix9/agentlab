// cluster.toml on disk -> the resolved cluster (resolution itself is @agentlab/platform/cluster's toml.ts); the companions'
// and channels' state files. What a cluster says about itself is utils/cluster.ts.
import {
  ConfigProblems,
  previousSubnets,
  resolveCluster,
  type ChannelsState,
  type CompanionState,
} from '@agentlab/platform/cluster';
import { Context, Effect, Layer } from 'effect';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Failed, isObject, stamp, Util, type UtilApi } from './util.ts';
import { channelsFile, dataOf, DEFAULT_PATH, parseToml, stateFile, type Cluster } from './utils/cluster.ts';

export {
  agent,
  agentIp,
  channelsFile,
  DEFAULT_DATA,
  DEFAULT_PATH,
  filesIp,
  gateway,
  hostSocket,
  netbirdEdge,
  parseToml,
  portsOnly,
  privateHttps,
  privateNetwork,
  stateFile,
  toJson,
  type AgentCfg,
  type Cluster,
} from './utils/cluster.ts';
export type { Companion as CompanionCfg } from '@agentlab/platform/cluster';
export {
  HOST_AGENT_ADDRESS,
  HOST_AGENT_ID,
  person,
  reserved,
  TINYAUTH_IMAGE,
  type HostAgentCfg,
  type HostAgentProject,
} from '@agentlab/platform/cluster';

export function ramBytes(): number {
  try {
    const line = readFileSync('/proc/meminfo', 'utf8')
      .split('\n')
      .find((l) => l.startsWith('MemTotal'));
    return Number(line?.split(/\s+/)[1] ?? 0) * 1024;
  } catch {
    return 0;
  }
}

// What resolving a cluster reads off this machine (resolution is synchronous, so these are plain functions).
export interface ConfigHost {
  ramBytes(): number;
  // the first part of a MagicDNS name ('box' for box.tail1234.ts.net) when this machine resolves it to the same address
  tailnetShort(domain: string): string;
  // who the host agent runs as when [host_agent] sets no user: the person running sudo agentctl, else whoever owns its
  // folder `folder` (so a root apply, the nightly update's, keeps it), else root ('')
  hostAgentUser(folder: string): string;
}

export const liveHost = (util: UtilApi): ConfigHost => {
  const addresses = (name: string): Set<string> => {
    try {
      const [rc, out] = Effect.runSync(util.run(['getent', 'hosts', name], { check: false, timeout: 3 }));
      return new Set(rc ? [] : out.split('\n').map((line) => line.split(/\s+/)[0] ?? ''));
    } catch {
      return new Set(); // a lookup that hangs is no answer
    }
  };
  return {
    ramBytes,
    hostAgentUser: (folder) => {
      const sudo = process.env['SUDO_USER'] ?? '';
      if (sudo && sudo !== 'root') return sudo;
      let uid = 0;
      try {
        uid = statSync(folder).uid;
      } catch {
        return '';
      }
      if (!uid) return '';
      const [rc, out] = Effect.runSync(util.run(['id', '-nu', String(uid)], { check: false }));
      return rc ? '' : out.trim();
    },
    tailnetShort: (domain) => {
      const name = domain.toLowerCase();
      const short = name.split('.')[0] ?? '';
      if (!name.endsWith('.ts.net') || !short) return '';
      const full = addresses(name);
      return [...addresses(short)].some((ip) => ip && full.has(ip)) ? short : '';
    },
  };
};

export interface ConfigApi {
  // the cluster.toml at `path`, resolved with the state files beside its data folder
  load(path?: string): Effect.Effect<Cluster, Failed>;
  loads(text: string, where?: string): Effect.Effect<Cluster, Failed>;
  resolve(
    raw: Record<string, unknown>,
    previous?: Record<string, number>,
    state?: CompanionState,
    channels?: ChannelsState,
  ): Effect.Effect<Cluster, Failed>;
  // {companions: [...], seeded: [names]}; seeded remembers which cluster.toml entries were already taken over
  loadState(data: string): Effect.Effect<CompanionState>;
  saveState(data: string, state: CompanionState): Effect.Effect<void>;
  // {channels: [...]}
  loadChannels(data: string): Effect.Effect<ChannelsState>;
  saveChannels(data: string, state: ChannelsState): Effect.Effect<void>;
  // record the cluster.toml companions this apply takes over (call only when really applying)
  persistSeeds(cfg: Cluster): Effect.Effect<void>;
}

const list = (v: unknown): unknown[] => (Array.isArray(v) ? (v as unknown[]) : []);

// a failure the person fixes is a Failed; anything else is a bug and stays a defect
const failedOrDie = (error: unknown): Effect.Effect<never, Failed> =>
  error instanceof Failed ? Effect.fail(error) : Effect.die(error);

export class Config extends Context.Service<Config, ConfigApi>()('agentlab/Config') {
  static make(util: UtilApi, host: ConfigHost = liveHost(util)): ConfigApi {
    const loadState = (data: string): Effect.Effect<CompanionState> =>
      Effect.map(util.loadJson(stateFile(data)), (loaded) => {
        const state = Array.isArray(loaded) ? { companions: loaded } : loaded;
        const s = isObject(state) ? state : {};
        return { companions: list(s['companions']).filter(isObject), seeded: list(s['seeded']).map(String) };
      });

    const loadChannels = (data: string): Effect.Effect<ChannelsState> =>
      Effect.map(util.loadJson(channelsFile(data)), (state) => ({
        channels: list(isObject(state) ? state['channels'] : undefined).filter(isObject),
      }));

    const saved = (path: string, state: unknown): Effect.Effect<void> =>
      Effect.gen(function* saving() {
        yield* Effect.sync(() => {
          mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        });
        yield* util.writeIfChanged(path, `${JSON.stringify(state, null, 1)}\n`, 0o600);
      });

    const resolve = (
      raw: Record<string, unknown>,
      previous: Record<string, number> = {},
      state?: CompanionState,
      channels?: ChannelsState,
    ): Effect.Effect<Cluster, Failed> =>
      Effect.try({
        try: () =>
          resolveCluster(raw, {
            previous,
            ...(state ? { state } : {}),
            ...(channels ? { channels } : {}),
            ramBytes: () => host.ramBytes(),
            shortHost: (domain) => host.tailnetShort(domain),
            hostAgentUser: (folder) => host.hostAgentUser(folder),
            warn: (msg) => {
              Effect.runSync(util.warn(msg));
            },
          }),
        catch: (error) => (error instanceof ConfigProblems ? new Failed(error.message) : error),
      }).pipe(Effect.catch(failedOrDie));

    const loads = (text: string, where = 'cluster.toml'): Effect.Effect<Cluster, Failed> =>
      Effect.gen(function* loading() {
        const raw = yield* Effect.try({ try: () => parseToml(text, where), catch: (e) => e }).pipe(
          Effect.catch(failedOrDie),
        );
        const data = dataOf(raw);
        const previous = previousSubnets(yield* util.loadJson(join(data, 'rendered', 'cluster.json')));
        return yield* resolve(raw, previous, yield* loadState(data), yield* loadChannels(data));
      });

    return {
      load: (path = DEFAULT_PATH) =>
        Effect.flatMap(
          Effect.try({
            try: () => readFileSync(path, 'utf8'),
            catch: (error) =>
              (error as NodeJS.ErrnoException).code === 'ENOENT'
                ? new Failed(`${path} not found: copy cluster.example.toml there and edit it`)
                : error,
          }).pipe(Effect.catch(failedOrDie)),
          (text) => loads(text, path),
        ),
      loads,
      resolve,
      loadState,
      saveState: (data, state) => saved(stateFile(data), state),
      loadChannels,
      saveChannels: (data, state) => saved(channelsFile(data), state),
      persistSeeds: (cfg) =>
        Effect.gen(function* seeding() {
          if (!cfg.seed.length) return;
          const state = yield* loadState(cfg.data);
          for (const c of cfg.companions) {
            if (cfg.seed.includes(c.name)) state.companions.push({ ...c, created_at: stamp(true) });
          }
          state.seeded = [...new Set([...state.seeded, ...cfg.seed])].sort();
          yield* saved(stateFile(cfg.data), state);
        }),
    };
  }

  static layer: Layer.Layer<Config, never, Util> = Layer.effect(
    Config,
    Effect.gen(function* made() {
      return Config.of(Config.make(yield* Util));
    }),
  );
}
