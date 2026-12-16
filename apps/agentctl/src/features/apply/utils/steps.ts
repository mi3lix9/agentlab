// How the steps of apply deal with what the services they call fail with.
import { Effect } from 'effect';
import { Failed, TimeoutExpired } from '@/core/errors.ts';
import { ApiError } from '@/features/network/index.ts';
import type { ApplyFailure } from './applied.ts';

// A failure to show stays one, a refused Cloudflare call is said as Failed, anything else is a crash.
export const failing = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, ApplyFailure, R> =>
  effect.pipe(
    Effect.catch((error): Effect.Effect<never, ApplyFailure> => {
      if (error instanceof Failed || error instanceof TimeoutExpired) return Effect.fail(error);
      if (error instanceof ApiError) return Effect.fail(new Failed(error.message));
      return Effect.die(error);
    }),
  );

// The effect's value, or `fallback` when it fails or crashes (an agent's folder that is not there yet, a file the agent
// wrote that cannot be read).
export const swallowed = <A, B, E, R>(effect: Effect.Effect<A, E, R>, fallback: B): Effect.Effect<A | B, never, R> =>
  Effect.catchCause(effect, () => Effect.succeed(fallback));
