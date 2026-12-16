// `agentlab-local status`, `show`, `stop`, `rotate` and `uninstall`: each says what it did in a line or two.
import { Context, Effect, Layer } from 'effect';
import { Say } from '@/core/say.ts';
import { NOT_SET_UP } from '@/core/utils/messages.ts';
import { StatusService, type StatusFailed } from './service.ts';
import { removed } from './utils/removal.ts';
import { shownLines, statusLines } from './utils/report.ts';

export class StatusCommand extends Context.Service<
  StatusCommand,
  {
    readonly status: () => Effect.Effect<void, StatusFailed>;
    readonly show: () => Effect.Effect<void, StatusFailed>;
    readonly stop: () => Effect.Effect<void, StatusFailed>;
    readonly rotate: () => Effect.Effect<void, StatusFailed>;
    readonly uninstall: () => Effect.Effect<void, StatusFailed>;
  }
>()('agentlab/status/StatusCommand', {
  make: Effect.gen(function* making() {
    const status = yield* StatusService;
    const say = yield* Say;
    const lines = (list: string[]) => Effect.forEach(list, say.say, { discard: true });

    return {
      status: () => Effect.flatMap(status.report(), (report) => lines(statusLines(report))),
      show: () => Effect.flatMap(status.shown(), (shown) => lines(shownLines(shown))),
      stop: () =>
        Effect.flatMap(status.stop(), (was) =>
          say.say(
            was ? 'Stopped, and it won’t start on its own again. agentlab-local starts it.' : 'Nothing was running.',
          ),
        ),
      rotate: () =>
        Effect.flatMap(status.rotate(), (rotation) => {
          if (rotation.kind === 'not-set-up') return say.say(NOT_SET_UP);
          if (rotation.kind === 'not-running')
            return say.fail('It has to be running to change its token: agentlab-local starts it, then run this again.');
          return rotation.started
            ? say.say('New token in use; the old one no longer works. Paste the new one into the agent’s connector.')
            : Effect.void;
        }),
      uninstall: () => Effect.flatMap(status.uninstall(), (gone) => say.say(removed(gone.dir, gone.binary))),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
