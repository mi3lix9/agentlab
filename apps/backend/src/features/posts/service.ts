// What the companion keeps of its posts in companion.db: the polls it runs, for the hub to show. What a poll is, and when
// it is posted, voted on and closed, is utils/polls.ts and utils/posts.ts; this is where it is stored.
import type { PollRow } from '@agentlab/platform/companion';
import { Context, Effect, Layer } from 'effect';
import { serve } from '@/core/companion-runtime.ts';
import { PostsRepository } from './repository.ts';

export class PostsService extends Context.Service<
  PostsService,
  {
    // the polls now: each written when it changed
    readonly polls: (rows: readonly PollRow[]) => Effect.Effect<void>;
  }
>()('agentlab/posts/PostsService', {
  make: Effect.gen(function* make() {
    const repo = yield* PostsRepository;
    return { polls: repo.polls };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(PostsRepository.layer));
}

serve(() => PostsService.layer);
