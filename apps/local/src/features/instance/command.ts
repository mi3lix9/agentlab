// `agentlab-local --foreground`: the instance run attached to this process, which the background service runs.
import { initWideEvents } from '@agentlab/platform/log';
import type { FsError } from '@agentlab/platform/io/errors';
import { Context, Effect, Layer } from 'effect';
import { ConfigStore } from '@/core/config.ts';
import type { ConfigBroken } from '@/core/errors.ts';
import { RunningStore } from '@/core/running.ts';
import { Say } from '@/core/say.ts';
import { NOT_SET_UP } from '@/core/utils/messages.ts';
import type { ServerFailed } from '@/features/server/index.ts';
import type { InstanceFailed } from './errors.ts';
import { InstanceService } from './service.ts';

export class InstanceCommand extends Context.Service<
  InstanceCommand,
  {
    readonly foreground: () => Effect.Effect<void, ConfigBroken | FsError | InstanceFailed | ServerFailed>;
  }
>()('agentlab/instance/InstanceCommand', {
  make: Effect.gen(function* making() {
    const instance = yield* InstanceService;
    const config = yield* ConfigStore;
    const store = yield* RunningStore;
    const say = yield* Say;

    // to the log, and to the terminal when this is one
    const said = (line: string): Effect.Effect<void> =>
      Effect.orDie(store.log(line)).pipe(
        Effect.andThen(Effect.suspend(() => (process.stdout.isTTY ? say.say(line) : Effect.void))),
      );

    return {
      foreground: () =>
        Effect.gen(function* foregrounding() {
          initWideEvents('agentlab-local', { quietInTerminal: true });
          const c = yield* config.load();
          if (!c) return yield* say.fail(NOT_SET_UP);
          yield* instance.run(c, said).pipe(Effect.tapError((e) => said(`could not start: ${e.message}`)));
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
