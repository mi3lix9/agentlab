// What the companion registers once its transports are in: what the tasks, the outbox and the reviews need of it, and
// every chat app listener and button handler (utils/wiring.ts).
import { Context, Effect, Layer } from 'effect';
import { ReviewsBoxService } from '@/features/reviews/index.ts';
import { useHosts, useReviews, wire } from './utils/wiring.ts';

export class CompanionsWiringService extends Context.Service<
  CompanionsWiringService,
  {
    // the reviews, the tasks and the outbox: before the first start-up step that reaches for them
    readonly useHosts: Effect.Effect<void>;
    readonly useReviews: Effect.Effect<void>;
    // every handler, once
    readonly wire: Effect.Effect<void>;
  }
>()('agentlab/companions/CompanionsWiringService', {
  make: Effect.gen(function* make() {
    const box = (yield* ReviewsBoxService).plain;
    return {
      useHosts: Effect.sync(useHosts),
      useReviews: Effect.sync(() => {
        useReviews(box);
      }),
      wire: Effect.promise(() => wire(box)),
    };
  }),
}) {
  static readonly layer: Layer.Layer<CompanionsWiringService, never, ReviewsBoxService> = Layer.effect(this, this.make);
}
