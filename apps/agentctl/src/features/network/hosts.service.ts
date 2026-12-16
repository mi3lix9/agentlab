// agentlab's marked block in /etc/hosts; apply only removes it now, nothing outside it is touched.
import { Context, Effect, Layer } from 'effect';
import { Util, type Failed, type Plan, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import { merged, PATH } from './utils/hostsfile.ts';

export interface NetworkHosts {
  // the block for `names` in the hosts file (removed when there are none), written only when it changes
  readonly ensure: (
    names: readonly string[],
    plan: Plan,
    path?: string,
  ) => Effect.Effect<void, Failed | TimeoutExpired>;
}

export class NetworkHostsService extends Context.Service<NetworkHostsService, NetworkHosts>()(
  'agentlab/network/NetworkHostsService',
) {
  static make(util: UtilApi): NetworkHosts {
    const ensure = (
      names: readonly string[],
      plan: Plan,
      path: string = PATH,
    ): Effect.Effect<void, Failed | TimeoutExpired> =>
      Effect.gen(function* ensuring() {
        const text = (yield* util.readText(path)) ?? '';
        const next = merged(text, names);
        if (next === text) return;
        if (plan.dry) {
          yield* plan.change(`point ${names.join(', ') || 'no names'} at the edge in ${path}`);
          return;
        }
        yield* util.writeIfChanged(path, next, 0o644);
        yield* plan.change(`${path}: ${names.join(', ') || 'no names'} -> 127.0.0.1 (the edge)`);
      });

    return { ensure };
  }

  static layer: Layer.Layer<NetworkHostsService, never, Util> = Layer.effect(
    NetworkHostsService,
    Effect.gen(function* made() {
      return NetworkHostsService.of(NetworkHostsService.make(yield* Util));
    }),
  );
}
