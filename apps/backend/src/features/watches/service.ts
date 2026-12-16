// What the owner and their companions do with the watches: the list the hub shows, what waits on the owner, a watch started,
// a button pressed, and the notices a companion posts. A refusal the engine makes (a bad PR, a second
// press) comes out as the Error it threw, with its HTTP status (the controller answers it).
import type { ActInput, GroupView, WatchView } from '@agentlab/core/watch';
import { Context, Effect, Layer } from 'effect';
import { WatchStepFailed } from './errors.ts';
import { WatchesRepository, type WaitingNotice } from './repository.ts';
import { act, asksOf, connectorList, start, startMany, type StartIn, type StartManyIn } from './utils/engine.ts';
import { WatchesHostService } from './host.service.ts';
import { groupOf, shownView } from './utils/view.ts';
import { watchOver } from './watch.machine.ts';

export type Started = Awaited<ReturnType<typeof start>>;
export type StartedMany = Awaited<ReturnType<typeof startMany>>;

const failed = (error: unknown): Error =>
  error instanceof Error ? error : new WatchStepFailed({ message: String(error) });

export class WatchesService extends Context.Service<
  WatchesService,
  {
    // every watch the hub shows (one whose view fails is left out), the connectors a plan may read and the one check
    // the running watches share, and each repository's own watch window in hours
    readonly list: Effect.Effect<{
      watches: WatchView[];
      connectors: string[];
      group: GroupView;
      repoHours: Record<string, number>;
    }>;
    // how many asks wait on the owner
    readonly needs: Effect.Effect<{ asks: number }>;
    readonly start: (input: StartIn) => Effect.Effect<Started, Error>;
    // several PRs started together: one plan, one Allow
    readonly startMany: (input: StartManyIn) => Effect.Effect<StartedMany, Error>;
    readonly act: (input: ActInput) => Effect.Effect<string, Error>;
    // the watch's row; its companion is the one it was asked from
    readonly companionOf: (id: string) => Effect.Effect<{ companion: string | undefined; over: boolean } | undefined>;
    // the notices waiting for the companion `caller`: its own and those of watches asked from nowhere
    readonly noticesFor: (caller: string) => Effect.Effect<WaitingNotice[]>;
    // the companion posted a notice; false (nothing marked) when it is another companion's
    readonly taken: (id: string, caller: string) => Effect.Effect<boolean>;
  }
>()('agentlab/watches/WatchesService', {
  make: Effect.gen(function* make() {
    const d = yield* WatchesHostService;
    const repo = yield* WatchesRepository;
    return {
      list: Effect.gen(function* list() {
        const rows = yield* repo.all();
        const views = yield* Effect.promise(() => Promise.all(rows.map((w) => shownView(d, w))));
        const group = yield* Effect.promise(() => groupOf(d));
        return {
          watches: views.filter((v) => v !== null),
          connectors: connectorList(d.ctx).map((c) => c.name),
          group,
          repoHours: yield* repo.repoHours(),
        };
      }),
      needs: Effect.sync(() => ({ asks: asksOf(d) })),
      start: (input) => Effect.tryPromise({ try: () => start(d, input), catch: failed }),
      startMany: (input) => Effect.tryPromise({ try: () => startMany(d, input), catch: failed }),
      act: (input) => Effect.tryPromise({ try: () => act(d, input), catch: failed }),
      companionOf: (id) =>
        Effect.map(repo.get(id), (w) => w && { companion: w.called?.companion, over: watchOver(w.state) }),
      noticesFor: (caller) =>
        Effect.map(repo.waiting(), (all) => all.filter((n) => n.called === null || n.called.companion === caller)),
      taken: (id, caller) =>
        Effect.gen(function* taken() {
          const n = (yield* repo.waiting()).find((x) => x.id === id);
          if (n && n.called !== null && n.called.companion !== caller) return false;
          yield* repo.taken(id, d.ctx.now());
          return true;
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(WatchesRepository.layer));
}
