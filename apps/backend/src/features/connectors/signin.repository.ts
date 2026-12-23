// runs.db's rows of the connectors' sign-ins: queries only; the rules are signin.machine.ts's and utils/signin.ts's.
import { eq } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { connectorSignins } from './schema.ts';

export type SigninRow = typeof connectorSignins.$inferSelect;

// What the keeper reads and writes, synchronously (a check takes a row and saves it in one go).
export interface SigninStore {
  get: (server: string) => SigninRow | undefined;
  save: (values: SigninRow) => void;
  all: () => SigninRow[];
}

export class ConnectorsSigninRepository extends Context.Service<
  ConnectorsSigninRepository,
  { readonly store: SigninStore }
>()('agentlab/connectors/ConnectorsSigninRepository', {
  make: Effect.map(Database, (db) => ({
    store: {
      get: (server) => db.select().from(connectorSignins).where(eq(connectorSignins.server, server)).get(),
      save: (values) => {
        db.insert(connectorSignins)
          .values(values)
          .onConflictDoUpdate({ target: connectorSignins.server, set: values })
          .run();
      },
      all: () => db.select().from(connectorSignins).all(),
    } satisfies SigninStore,
  })),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
