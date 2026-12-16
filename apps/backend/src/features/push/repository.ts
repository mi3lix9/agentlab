// hub.db's push tables: web push subscriptions, Bark devices and their alert switches, and the log of what went to a
// phone.
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { PeopleOwnersRepository } from '@/features/people/index.ts';
import { barkAlerts, barkDevices, notifyLog, pushSubscriptions } from './schema.ts';

export type SubscriptionRow = typeof pushSubscriptions.$inferSelect;
export type BarkRow = typeof barkDevices.$inferSelect;
export type LogRow = typeof notifyLog.$inferSelect;
export type NewLogRow = typeof notifyLog.$inferInsert;
export type AlertSwitch = typeof barkAlerts.$inferSelect;

export class PushRepository extends Context.Service<
  PushRepository,
  {
    readonly people: Effect.Effect<string[]>; // everyone with a web push subscription
    readonly subscriptions: (email: string) => Effect.Effect<SubscriptionRow[]>; // oldest first
    // the person's newest `keep` stay
    readonly addSubscription: (row: SubscriptionRow, keep: number) => Effect.Effect<void>;
    readonly removeSubscription: (email: string, endpoint: string) => Effect.Effect<boolean>;
    readonly bark: (email: string) => Effect.Effect<{ device: BarkRow; alerts: AlertSwitch[] } | undefined>;
    readonly saveBark: (device: BarkRow, alerts: readonly AlertSwitch[]) => Effect.Effect<void>;
    readonly log: (email: string, limit: number) => Effect.Effect<LogRow[]>; // newest first
    readonly addLog: (row: NewLogRow, keep: number) => Effect.Effect<void>; // the person's newest `keep` stay
  }
>()('agentlab/push/PushRepository', {
  make: Effect.gen(function* make() {
    const db = yield* Database;
    const owners = yield* PeopleOwnersRepository;
    return {
      people: Effect.sync(() =>
        db
          .selectDistinct({ email: pushSubscriptions.email })
          .from(pushSubscriptions)
          .orderBy(asc(pushSubscriptions.email))
          .all()
          .map((r) => r.email),
      ),
      subscriptions: (email) =>
        Effect.sync(() =>
          db
            .select()
            .from(pushSubscriptions)
            .where(eq(pushSubscriptions.email, email))
            .orderBy(asc(pushSubscriptions.createdMs))
            .all(),
        ),
      addSubscription: (row, keep) =>
        Effect.gen(function* adding() {
          yield* owners.ensure(row.email);
          yield* Effect.sync(() => {
            db.transaction((tx) => {
              tx.insert(pushSubscriptions)
                .values(row)
                .onConflictDoUpdate({ target: pushSubscriptions.endpoint, set: row })
                .run();
              const stale = tx
                .select({ endpoint: pushSubscriptions.endpoint })
                .from(pushSubscriptions)
                .where(eq(pushSubscriptions.email, row.email))
                .orderBy(desc(pushSubscriptions.createdMs))
                .offset(keep)
                .limit(-1)
                .all()
                .map((r) => r.endpoint);
              if (stale.length) tx.delete(pushSubscriptions).where(inArray(pushSubscriptions.endpoint, stale)).run();
            });
          });
        }),
      removeSubscription: (email, endpoint) =>
        Effect.sync(
          () =>
            db
              .delete(pushSubscriptions)
              .where(and(eq(pushSubscriptions.email, email), eq(pushSubscriptions.endpoint, endpoint)))
              .returning({ endpoint: pushSubscriptions.endpoint })
              .all().length > 0,
        ),
      bark: (email) =>
        Effect.sync(() => {
          const device = db.select().from(barkDevices).where(eq(barkDevices.email, email)).get();
          if (!device) return undefined;
          return { device, alerts: db.select().from(barkAlerts).where(eq(barkAlerts.email, email)).all() };
        }),
      saveBark: (device, alerts) =>
        Effect.gen(function* saving() {
          yield* owners.ensure(device.email);
          yield* Effect.sync(() => {
            db.transaction((tx) => {
              tx.insert(barkDevices)
                .values(device)
                .onConflictDoUpdate({ target: barkDevices.email, set: device })
                .run();
              tx.delete(barkAlerts).where(eq(barkAlerts.email, device.email)).run();
              if (alerts.length)
                tx.insert(barkAlerts)
                  .values([...alerts])
                  .run();
            });
          });
        }),
      log: (email, limit) =>
        Effect.sync(() =>
          db
            .select()
            .from(notifyLog)
            .where(eq(notifyLog.email, email))
            .orderBy(desc(notifyLog.atMs), desc(notifyLog.id))
            .limit(limit)
            .all(),
        ),
      addLog: (row, keep) =>
        Effect.gen(function* logging() {
          yield* owners.ensure(row.email);
          yield* Effect.sync(() => {
            db.transaction((tx) => {
              tx.insert(notifyLog).values(row).run();
              const stale = tx
                .select({ id: notifyLog.id })
                .from(notifyLog)
                .where(eq(notifyLog.email, row.email))
                .orderBy(desc(notifyLog.atMs), desc(notifyLog.id))
                .offset(keep)
                .limit(-1)
                .all()
                .map((r) => r.id);
              if (stale.length) tx.delete(notifyLog).where(inArray(notifyLog.id, stale)).run();
            });
          });
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(PeopleOwnersRepository.layer));
}
