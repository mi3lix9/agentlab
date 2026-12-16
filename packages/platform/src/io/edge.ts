// An Effect run at the edge of plain code (a sync function, an async method): its failure is thrown as the error that
// caused it, so what the plain code caught before it catches still. The backend's services use the Effects directly.
import { Effect } from 'effect';

interface Caused {
  readonly cause: unknown;
}

export const edge = {
  sync: <A, E extends Caused>(effect: Effect.Effect<A, E>): A =>
    Effect.runSync(Effect.mapError(effect, (error) => error.cause)),
  promise: <A, E extends Caused>(effect: Effect.Effect<A, E>): Promise<A> =>
    Effect.runPromise(Effect.mapError(effect, (error) => error.cause)),
};
