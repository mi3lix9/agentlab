// The people hub.db's rows are about: a person is added the first time a row of theirs is written.
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { rowOwners } from './schema.ts';

export class PeopleOwnersRepository extends Context.Service<
  PeopleOwnersRepository,
  { readonly ensure: (email: string) => Effect.Effect<void> }
>()('agentlab/people/PeopleOwnersRepository', {
  make: Effect.gen(function* make() {
    const db = yield* Database;
    return {
      ensure: (email) =>
        Effect.sync(() => {
          db.insert(rowOwners).values({ email }).onConflictDoNothing().run();
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
