// The person's own inbox: a row put off (or brought back), never an answer to it. The page counts in epoch ms.
import { asString as str } from '@agentlab/platform/utils/json';
import { Context, Effect, Layer } from 'effect';
import { Answer } from '@/core/answer.ts';
import { route, type Route } from '@/features/display/index.ts';

export class InboxController extends Context.Service<InboxController, { readonly routes: readonly Route[] }>()(
  'agentlab/inbox/InboxController',
  {
    make: Effect.gen(function* make() {
      const answer = yield* Answer;
      return {
        routes: [
          route('POST', '/api/inbox/snooze', 'overview.needs', (v, _m, b) =>
            answer.answered(
              'hub.inbox.snooze',
              v.services.inbox.snooze(v.ctx.viewer.email, str(b['key']), Math.trunc(Number(b['until']) || 0)),
            ),
          ),
        ],
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(Answer.layer));
}
