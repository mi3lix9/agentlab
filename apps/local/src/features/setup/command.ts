// `agentlab-local --hub … --agent … --code …`, and plain `agentlab-local`: pairs and starts what is saved.
import { Context, Effect, Layer } from 'effect';
import { SetupService, type ConnectFailed } from './service.ts';
import type { Connect } from './utils/connect.ts';

export class SetupCommand extends Context.Service<
  SetupCommand,
  {
    readonly connect: (a: Connect) => Effect.Effect<void, ConnectFailed>;
  }
>()('agentlab/setup/SetupCommand', {
  make: Effect.gen(function* making() {
    const setup = yield* SetupService;
    return { connect: (a) => setup.connect(a) };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
