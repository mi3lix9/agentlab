// The companion's wiring, as its start makes it (the tests run its pieces one at a time).
import { Effect, Layer } from 'effect';
import { CompanionsWiringService } from '#backend/src/features/companions/index.ts';
import { ReviewsBoxService } from '#backend/src/features/reviews/index.ts';

const wiring = Effect.service(CompanionsWiringService).pipe(
  Effect.provide(CompanionsWiringService.layer.pipe(Layer.provide(ReviewsBoxService.layer))),
);

export const useHosts = (): void => {
  Effect.runSync(wiring.pipe(Effect.flatMap((w) => w.useHosts)));
};
export const wire = (): Promise<void> => Effect.runPromise(wiring.pipe(Effect.flatMap((w) => w.wire)));
