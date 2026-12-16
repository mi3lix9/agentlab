// What a command or a check fails with, and work whose throw is a failure to show.
import { Effect } from 'effect';
import { Failed, type TimeoutExpired } from '@/core/errors.ts';

// What a command or a check fails with: a failure to show, or a command that ran too long.
export type Fails = Failed | TimeoutExpired;

// Work out something that fails with a Failed or a Needs: that is its failure, any other error a crash.
export const worked = <A>(work: () => A): Effect.Effect<A, Failed> =>
  Effect.try({ try: work, catch: (error) => error }).pipe(
    Effect.catch((error) => (error instanceof Failed ? Effect.fail(error) : Effect.die(error))),
  );
