import { Cause, Effect } from 'effect';

// `work` now and then each `ms` after it ends, for as long as its scope lasts; what it fails or dies with is `failed`'s.
export function every<E, R>(
  ms: number,
  work: Effect.Effect<void, E, R>,
  failed: (error: unknown) => void,
): Effect.Effect<never, never, R> {
  return work.pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        failed(Cause.squash(cause));
      }),
    ),
    Effect.andThen(Effect.sleep(ms)),
    Effect.forever,
  );
}
