// A promise as an Effect: its errors of `kind` are the Effect's failures, any other error is a defect.
import { Effect } from 'effect';

export function attempt<A, E extends Error>(
  kind: abstract new (...args: never[]) => E,
  run: () => Promise<A>,
): Effect.Effect<A, E> {
  return Effect.tryPromise({ try: run, catch: (error) => error }).pipe(
    Effect.catch((error) => (error instanceof kind ? Effect.fail(error) : Effect.die(error))),
  );
}
