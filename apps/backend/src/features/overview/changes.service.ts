// What changed upstream, as the hub learns it: one changes-feed subscription per service (Docket now), however many
// tabs are open, fanned out to each tab's /api/events. A tab is told only the names of what changed (never a row) and
// refetches what it shows of them.
import { follow, type FollowOptions } from '@agentlab/platform/changes';
import { Context, Effect, Layer, PubSub, type Scope } from 'effect';
import type { Kept, Told } from './utils/types.ts';

export interface ChangesApi {
  // a tab's own subscription, for as long as its scope
  readonly subscribe: Effect.Effect<PubSub.Subscription<Told>, never, Scope.Scope>;
  tell(told: Told): void;
  // Follows `upstream`'s feed at `base` until interrupted: each change drops what `kept` holds and reaches the tabs, and
  // a reset tells them everything of it may have changed. While the feed is down nothing is kept (and the tabs are not
  // told: a stream resumed with its last seq brings what changed meanwhile).
  follow(upstream: string, base: string, kept: readonly Kept[], options?: FollowOptions): Effect.Effect<never>;
}

export class OverviewChangesService extends Context.Service<OverviewChangesService, ChangesApi>()(
  'agentlab/overview/OverviewChangesService',
) {
  static readonly make: Effect.Effect<ChangesApi> = Effect.gen(function* changes() {
    const pubsub = yield* PubSub.unbounded<Told>();
    const tell = (told: Told): void => {
      PubSub.publishUnsafe(pubsub, told);
    };
    return {
      subscribe: PubSub.subscribe(pubsub),
      tell,
      follow: (upstream, base, kept, options) => {
        const changed = (live: boolean) => {
          for (const k of kept) k.changed(live);
        };
        return follow(
          base,
          {
            change: (e) => {
              changed(true);
              tell({ upstream, topic: e.topic, id: e.id });
            },
            reset: () => {
              changed(true);
              tell({ upstream, topic: '', id: '' });
            },
            down: () => {
              changed(false);
            },
          },
          options,
        );
      },
    };
  });

  static readonly layer: Layer.Layer<OverviewChangesService> = Layer.effect(this, this.make);
}
