// `work`, or a rejection with late()'s words once `ms` pass without an answer; the timer never outlives the race.
import { Effect } from 'effect';

export function withTimeout<T>(work: Promise<T>, ms: number, late: () => string): Promise<T> {
  return Effect.runPromise(
    Effect.promise(() => work).pipe(
      Effect.timeoutOrElse({ duration: ms, orElse: () => Effect.fail(new Error(late())) }),
    ),
  );
}
