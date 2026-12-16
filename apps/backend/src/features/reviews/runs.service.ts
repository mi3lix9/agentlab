// The hand-overs of the runs: a pull request handed to the owner's companion for a run that is over since is withdrawn
// (an earlier version left it when its run stopped), so its companion stops the review instead of going on with it.
import { Context, Effect, Layer } from 'effect';
import { ReviewsService } from './service.ts';
import { RunStages } from './utils/stages.ts';

export class ReviewsRunService extends Context.Service<
  ReviewsRunService,
  { readonly withdrawStranded: (nowMs: number) => Effect.Effect<void> }
>()('agentlab/reviews/ReviewsRunService', {
  make: Effect.gen(function* make() {
    const stages = yield* RunStages;
    const reviews = yield* ReviewsService;
    return {
      withdrawStranded: (nowMs: number) =>
        Effect.gen(function* withdrawStranded() {
          for (const h of yield* reviews.openAll()) {
            if (yield* stages.over(h.runId)) yield* reviews.withdraw(h, nowMs);
          }
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(ReviewsService.layer));
}
