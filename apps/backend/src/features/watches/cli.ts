// The `watch` command: the owner's PR watches from T3, through the Accounts app on loopback with the agent's Accounts
// key (the same owner routes the hub uses). A watch started here tells the owner in their own chat. Allowing a watch's plan (the
// connectors its checks read, a release call that isn't read-only), a merge or an undo is the owner's, signed by the hub
// or their chat app, so never from here.
import { Context, Effect, Layer } from 'effect';
import { WatchCommandFailed } from './errors.ts';
import { WatchesOwnerClient } from './owner.client.ts';
import { failure, watchOf, type WatchCalls } from './utils/command.ts';

export class WatchesCli extends Context.Service<
  WatchesCli,
  {
    // what to print; fails with what went wrong (`api`: the Accounts app's calls, the owner client's by default)
    readonly watch: (args: string[], now?: number, api?: WatchCalls) => Effect.Effect<string, WatchCommandFailed>;
    // the command's run: 0 or 1, what went wrong on stderr
    readonly run: (
      args: string[],
      out: (t: string) => void,
      err: (t: string) => void,
      api?: WatchCalls,
    ) => Effect.Effect<number>;
  }
>()('agentlab/watches/WatchesCli', {
  make: Effect.gen(function* make() {
    const owner = yield* WatchesOwnerClient;
    const watch = (args: string[], now = Date.now(), api?: WatchCalls) =>
      Effect.gen(function* watch() {
        const calls = api ?? (yield* owner.calls());
        return yield* Effect.tryPromise({
          try: () => watchOf(calls, args, now),
          catch: (error) => new WatchCommandFailed({ message: failure(error) }),
        });
      });
    return {
      watch,
      run: (args, out, err, api) =>
        watch(args, undefined, api).pipe(
          Effect.match({
            onSuccess: (text) => {
              out(`${text}\n`);
              return 0;
            },
            onFailure: (error) => {
              err(`watch: ${error.message}\n`);
              return 1;
            },
          }),
        ),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(WatchesOwnerClient.layer));
}
