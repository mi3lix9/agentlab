// A set of changes that all happen or none does: the work runs between `begin immediate` and `commit`, and a failure,
// defect or interruption rolls it back. Inside one already open it joins that one. The database is one synchronous
// connection, so the work inside must not wait on anything else: what it would queue is held until after the commit.
import { Context, Effect, Exit, Layer } from 'effect';
import { Database } from './database.ts';

export class Transaction extends Context.Service<
  Transaction,
  { readonly atomic: <A, E>(work: Effect.Effect<A, E>) => Effect.Effect<A, E> }
>()('agentlab/Transaction', {
  make: Effect.gen(function* make() {
    const { $client } = yield* Database;
    return {
      atomic: <A, E>(work: Effect.Effect<A, E>) =>
        Effect.suspend(() =>
          $client.inTransaction
            ? work
            : Effect.acquireUseRelease(
                Effect.sync(() => {
                  $client.run('begin immediate');
                }),
                () => work,
                (_, exit) =>
                  Effect.sync(() => {
                    $client.run(Exit.isSuccess(exit) ? 'commit' : 'rollback');
                  }),
              ),
        ),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
