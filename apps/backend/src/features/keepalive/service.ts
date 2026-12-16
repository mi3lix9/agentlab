// The switch and the jobs that follow it: on, each pingable provider has one ping job; off, none.
import type { Queue } from 'bullmq';
import { Context, Effect, Layer } from 'effect';
import type { KeepaliveView } from '@agentlab/core/keepalive';
import { AgentQueue } from '@/core/queue.ts';
import { KeepaliveDepsService } from './deps.service.ts';
import { reconcile, view, type Deps } from './utils/keepalive.ts';

export class KeepaliveService extends Context.Service<
  KeepaliveService,
  {
    readonly view: Effect.Effect<KeepaliveView>;
    // the switch saved and the jobs in step with it -> the view after
    readonly save: (enabled: boolean) => Effect.Effect<KeepaliveView>;
    // the jobs in step with the switch and T3's providers (each minute, and at start)
    readonly follow: Effect.Effect<void>;
  }
>()('agentlab/keepalive/KeepaliveService') {
  // what the agent gives it: `deps` (T3's providers, the sign-ins, the pool's usage data, the model call, the switch's
  // file) and its own queue
  static make(deps: Deps, queue: Queue): Context.Service.Shape<typeof KeepaliveService> {
    const follow = Effect.promise(() => reconcile(queue, deps));
    const shown = Effect.promise(() => view(queue, deps));
    return {
      view: shown,
      save: (enabled) =>
        Effect.gen(function* save() {
          deps.save(enabled);
          yield* follow;
          return yield* shown;
        }),
      follow,
    };
  }

  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* layer() {
      return KeepaliveService.make(yield* KeepaliveDepsService, yield* AgentQueue);
    }),
  ).pipe(Layer.provide(KeepaliveDepsService.layer));
}
