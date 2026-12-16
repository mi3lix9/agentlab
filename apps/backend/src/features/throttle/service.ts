// The broker that admits agents' heavy jobs (installs, builds, tests) once their agent and the shared pool have room: a
// live admission service, not background work. A waiting shim hears back within half a second. The agent's end of the
// same handshake is run.service.ts.
import { wide } from '@agentlab/platform/log/wide';
import { Cause, Context, Effect, Layer } from 'effect';
import { whyOf } from '@/core/errors.ts';
import { HostContext } from '@/core/host-context.ts';
import { ThrottleBrokerService } from './broker.service.ts';
import { ThrottleFactsService } from './facts.service.ts';
import { ThrottlePeaksService } from './peaks.service.ts';
import { ThrottleSpoolService } from './spool.service.ts';
import { POLL_MS } from './utils/settings.ts';

export class ThrottleService extends Context.Service<
  ThrottleService,
  { readonly serve: Effect.Effect<void> } // admits until it is interrupted
>()('agentlab/throttle/ThrottleService') {
  static readonly make = Effect.gen(function* make() {
    const { log } = yield* Effect.service(HostContext);
    const broker = yield* ThrottleBrokerService;
    const tick = broker.tick.pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          log.error(`tick failed: ${whyOf(Cause.squash(cause))}`); // keep serving
        }),
      ),
    );
    // being interrupted is how it stops
    return { serve: Effect.forever(Effect.andThen(tick, Effect.sleep(POLL_MS))).pipe(wide('host.throttle.serve')) };
  });

  static readonly layer: Layer.Layer<ThrottleService, never, HostContext> = Layer.effect(this, this.make).pipe(
    Layer.provide(ThrottleBrokerService.layer),
    Layer.provide(Layer.mergeAll(ThrottlePeaksService.layer, ThrottleFactsService.layer, ThrottleSpoolService.layer)),
  );
}
