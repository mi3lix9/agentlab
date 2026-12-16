// How code that takes a Promise (a queue job's handler, a route's, a host's callback) runs an Effect: the entry makes the
// one runner, over the services it provided, so no feature runs an Effect itself.
import { Context, Layer, type Effect, type Fiber } from 'effect';

export interface RunOptions {
  readonly signal?: AbortSignal;
}

// What an entry runs Effects with: `Effect` itself (`Runner.layer(Effect)`) or a runtime over its services.
export interface Execution {
  readonly runPromise: <A, E>(effect: Effect.Effect<A, E>, options?: RunOptions) => Promise<A>;
  readonly runFork: <A, E>(effect: Effect.Effect<A, E>) => Fiber.Fiber<A, E>;
  readonly runSync: <A, E>(effect: Effect.Effect<A, E>) => A;
}

export interface RunApi {
  readonly promise: <A, E>(effect: Effect.Effect<A, E>, options?: RunOptions) => Promise<A>;
  // `effect` on its own fiber (a stream a request leaves open); what it returns interrupts it
  readonly fork: <A, E>(effect: Effect.Effect<A, E>) => () => void;
  // an Effect that only does synchronous work, for the plain code that can't wait for a Promise
  readonly sync: <A, E>(effect: Effect.Effect<A, E>) => A;
}

export class Runner extends Context.Service<Runner, RunApi>()('agentlab/Runner') {
  static make(execution: Execution): RunApi {
    return {
      promise: (effect, options) => execution.runPromise(effect, options),
      fork: (effect) => {
        const fiber = execution.runFork(effect);
        return () => {
          fiber.interruptUnsafe();
        };
      },
      sync: (effect) => execution.runSync(effect),
    };
  }

  static layer(execution: Execution): Layer.Layer<Runner> {
    return Layer.succeed(Runner, Runner.make(execution));
  }
}
