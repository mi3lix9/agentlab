// channel: change the owner's channels (their chat-app connections, run by their channels service) and which of this
// agent's companions listen on each. Like `companion`, every change is a request file the host's watcher acts on.
import { Context, Effect, Layer } from 'effect';
import type { Deps } from '@/features/companions/index.ts';
import { ChannelCommand, run, type HostAsker } from './utils/command.ts';
import type { Apis } from './utils/tokens.ts';

export class ChannelsCli extends Context.Service<
  ChannelsCli,
  {
    // the command's run: what it exits with (an Exit's code, its message on `err`; 0; or the usage's 2)
    readonly run: (
      deps: Deps,
      asker: HostAsker,
      argv: readonly string[],
      err: (text: string) => void,
      apis?: Apis,
      fetcher?: typeof fetch,
    ) => Effect.Effect<number>;
  }
>()('agentlab/channels/ChannelsCli', {
  make: Effect.succeed({
    run: (deps, asker, argv, err, apis, fetcher) =>
      Effect.promise(() => run(new ChannelCommand(deps, asker, apis, fetcher), argv, err)),
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
