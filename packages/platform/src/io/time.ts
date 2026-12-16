// Waiting and timers, on Effect's clock: a pause, and callbacks run once or on an interval that can be cancelled.
import { Effect } from 'effect';

export interface Timer {
  cancel(): void;
}

export const pause = (ms: number): Promise<void> => Effect.runPromise(Effect.sleep(ms));

// `run` once after `ms`.
export function after(ms: number, run: () => void): Timer {
  const fiber = Effect.runFork(Effect.sleep(ms).pipe(Effect.andThen(Effect.sync(run))));
  return {
    cancel: () => {
      fiber.interruptUnsafe();
    },
  };
}

// `run` every `ms` (first after `ms`), until cancelled.
export function every(ms: number, run: () => void): Timer {
  const fiber = Effect.runFork(Effect.sleep(ms).pipe(Effect.andThen(Effect.sync(run)), Effect.forever));
  return {
    cancel: () => {
      fiber.interruptUnsafe();
    },
  };
}
