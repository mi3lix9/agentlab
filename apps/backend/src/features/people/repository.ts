// Docket's people table, and the names in Linear of those who connected a board with their own key: reads and writes, no
// rules.
import { eq, sql } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { boardLinear } from '@/features/boards/index.ts';
import { people } from './docket.schema.ts';

export type PersonRow = typeof people.$inferSelect;

export class PeopleRepository extends Context.Service<
  PeopleRepository,
  {
    readonly emails: Effect.Effect<string[]>;
    readonly handles: Effect.Effect<string[]>;
    readonly insert: (row: PersonRow) => Effect.Effect<void>;
    readonly byEmail: (email: string) => Effect.Effect<PersonRow | undefined>;
    readonly byHandle: (handle: string) => Effect.Effect<PersonRow | undefined>;
    readonly update: (email: string, set: Pick<PersonRow, 'handle' | 'name' | 'handleSet'>) => Effect.Effect<void>;
    // their own name in Linear, from each board connected with their key
    readonly linearNames: (email: string) => Effect.Effect<string[]>;
  }
>()('agentlab/people/PeopleRepository', {
  make: Effect.gen(function* make() {
    const db = yield* Database;
    return {
      emails: Effect.sync(() =>
        db
          .select({ email: people.email })
          .from(people)
          .all()
          .map((r) => r.email),
      ),
      handles: Effect.sync(() =>
        db
          .select({ handle: people.handle })
          .from(people)
          .all()
          .map((r) => r.handle),
      ),
      insert: (row) =>
        Effect.sync(() => {
          db.insert(people).values(row).run();
        }),
      byEmail: (email) => Effect.sync(() => db.select().from(people).where(eq(people.email, email)).get()),
      byHandle: (handle) => Effect.sync(() => db.select().from(people).where(eq(people.handle, handle)).get()),
      update: (email, set) =>
        Effect.sync(() => {
          db.update(people).set(set).where(eq(people.email, email)).run();
        }),
      linearNames: (email) =>
        Effect.sync(() =>
          db
            .select({ name: boardLinear.meName })
            .from(boardLinear)
            .where(sql`lower(${boardLinear.keyBy}) = ${email}`)
            .all()
            .map((r) => r.name.trim()),
        ),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
