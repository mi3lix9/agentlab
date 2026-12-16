// The display table: each changed item's mode, and whether the hub is presenting.
import { eq } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import type { Mode } from './utils/items.ts';
import { display, displayState } from './schema.ts';

export class DisplayRepository extends Context.Service<
  DisplayRepository,
  {
    readonly modes: Effect.Effect<Record<string, Mode>>;
    readonly setMode: (key: string, mode: Mode) => Effect.Effect<void>;
    readonly presenting: Effect.Effect<boolean>;
    readonly setPresenting: (on: boolean) => Effect.Effect<void>;
  }
>()('agentlab/display/DisplayRepository', {
  make: Effect.gen(function* make() {
    const db = yield* Database;
    return {
      modes: Effect.sync(() =>
        Object.fromEntries(
          db
            .select()
            .from(display)
            .all()
            .map((r) => [r.key, r.mode]),
        ),
      ),
      setMode: (key, mode) =>
        Effect.sync(() => {
          db.insert(display).values({ key, mode }).onConflictDoUpdate({ target: display.key, set: { mode } }).run();
        }),
      presenting: Effect.sync(
        () => db.select().from(displayState).where(eq(displayState.id, 1)).get()?.presenting ?? false,
      ),
      setPresenting: (on) =>
        Effect.sync(() => {
          db.insert(displayState)
            .values({ id: 1, presenting: on })
            .onConflictDoUpdate({ target: displayState.id, set: { presenting: on } })
            .run();
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
