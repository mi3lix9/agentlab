// The Display page: what the page shows, and the person's choices (an admin's).
import { asString as str } from '@agentlab/platform/utils/json';
import { Context, Effect, Layer } from 'effect';
import { Answer } from '@/core/answer.ts';
import { DisplayService } from './service.ts';
import { displaySettings } from './utils/page.ts';
import { route, type Route } from './utils/routes.ts';

export class DisplayController extends Context.Service<DisplayController, { readonly routes: readonly Route[] }>()(
  'agentlab/display/DisplayController',
  {
    make: Effect.gen(function* make() {
      const answer = yield* Answer;
      const display = yield* DisplayService;
      return {
        routes: [
          route('GET', '/api/display', 'display', (v) => displaySettings(v.ctx)),
          route('POST', '/api/display/mode', 'display', (v, _m, b) =>
            Effect.as(
              answer.answered('hub.display.set-mode', display.setMode(v.ctx.cluster, str(b['key']), b['value'])),
              'Saved.',
            ),
          ),
          route('POST', '/api/display/presenting', 'display', (_v, _m, b) =>
            Effect.gen(function* presenting() {
              const on = b['toggle'] ? !(yield* display.load).presenting : Boolean(b['on']);
              yield* display.setPresenting(on);
              return 'Done.';
            }),
          ),
        ],
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(Answer.layer));
}
