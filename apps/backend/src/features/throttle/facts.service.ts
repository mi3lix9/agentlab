// Live memory, memory-pressure and disk-pressure facts the throttle admits against: the cgroups and PSI files, docker for
// which agent's container is in which cgroup, and the disk budget in the watcher's folder.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ClusterJson } from '@agentlab/platform/cluster';
import { Context, Effect, Layer } from 'effect';
import type { Runner } from '@/core/run.ts';
import { watchStore } from '@/core/watch-folder.ts';
import { HostContext } from '@/core/host-context.ts';
import { heavyRefusals } from '@/features/storage/index.ts';
import { pressureOf, scopeOf, usageOf } from './utils/facts.ts';
import type { MemoryUse } from './utils/scheduler.ts';
import { POOL_CGROUP } from './utils/settings.ts';

const RESOLVE_EVERY_MS = 60_000;

const read = (path: string): string => readFileSync(path, 'utf8');

const usage = (cgroup: string): MemoryUse =>
  usageOf(read(join(cgroup, 'memory.stat')), read(join(cgroup, 'memory.current')), read(join(cgroup, 'memory.max')));

interface Facts {
  readonly pool: Effect.Effect<MemoryUse>;
  readonly agent: (agent: string, homes: ReadonlyMap<string, string>) => Effect.Effect<MemoryUse | undefined>;
  readonly memoryPressure: Effect.Effect<number>;
  readonly ioPressure: Effect.Effect<number>;
  // by agent, why its heavy jobs may not start (the disk is full)
  readonly refused: (cluster: Pick<ClusterJson, 'agents' | 'storage'>) => Effect.Effect<Map<string, string>>;
}

export class ThrottleFactsService extends Context.Service<ThrottleFactsService, Facts>()(
  'agentlab/throttle/ThrottleFactsService',
) {
  // `watch`: the watcher's folder, whose usage.json has the disk budget and the agents' shares as last measured.
  static make(run: Runner, watch: string): Facts {
    const store = watchStore(watch);
    // Which agent's container is in which cgroup; docker is asked (slowly) only when a container appeared or was replaced.
    let scopes = new Map<string, string>();
    let resolvedAt = 0;

    const resolve = (homes: ReadonlyMap<string, string>) =>
      Effect.gen(function* resolving() {
        const ids = (yield* Effect.promise(() => run(['docker', 'ps', '-q', '--no-trunc']))).out
          .split(/\s+/)
          .filter(Boolean);
        if (!ids.length) return new Map<string, string>();
        let containers: { Id: string; Mounts: { Source: string; Destination: string }[] }[];
        try {
          const inspected = yield* Effect.promise(() => run(['docker', 'inspect', ...ids]));
          containers = JSON.parse(inspected.out || '[]') as typeof containers;
        } catch {
          return new Map<string, string>();
        }
        const byHome = new Map([...homes].map(([id, home]) => [home.replace(/\/+$/, ''), id]));
        const found = new Map<string, string>();
        for (const c of containers) {
          const home = c.Mounts.find((m) => m.Destination === '/home/agent')?.Source.replace(/\/+$/, '');
          const scope = scopeOf(POOL_CGROUP, c.Id);
          const agent = home === undefined ? undefined : byHome.get(home);
          if (agent && existsSync(scope)) found.set(agent, scope);
        }
        return found;
      });

    const current = (homes: ReadonlyMap<string, string>) =>
      Effect.gen(function* currently() {
        const changed =
          [...homes.keys()].some((a) => !scopes.has(a)) || [...scopes.values()].some((s) => !existsSync(s));
        if (changed && Date.now() - resolvedAt > RESOLVE_EVERY_MS) {
          scopes = yield* resolve(homes);
          resolvedAt = Date.now();
        }
        return scopes;
      });

    return {
      pool: Effect.sync(() => usage(POOL_CGROUP)),
      agent: (agent, homes) =>
        Effect.gen(function* measuring() {
          const scope = (yield* current(homes)).get(agent);
          if (!scope) return undefined;
          try {
            return usage(scope);
          } catch {
            return undefined; // it stopped in between
          }
        }),
      memoryPressure: Effect.sync(() => pressureOf(read('/proc/pressure/memory'))),
      ioPressure: Effect.sync(() => pressureOf(read('/proc/pressure/io'))),
      refused: (cluster) => Effect.sync(() => heavyRefusals(store, cluster, 'This build or test run')),
    };
  }

  static readonly layer: Layer.Layer<ThrottleFactsService, never, HostContext> = Layer.effect(
    this,
    Effect.map(Effect.service(HostContext), (host) => this.of(this.make(host.run, host.paths.watch))),
  );
}
