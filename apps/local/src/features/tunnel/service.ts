// The tunnel feature: a quick tunnel to the server (its program fetched when missing). cloudflared is run as this process's
// child: ready once a line of its output says where it answers, failed when it exits first or says nothing in time. It
// ends with the scope, so nothing outlives a stop.
import { Context, Deferred, Effect, Layer, type Scope } from 'effect';
import { Programs } from '@/core/programs.ts';
import type { Config } from '@/core/utils/config.ts';
import { TunnelCloudflaredService } from './cloudflared.service.ts';
import { TunnelFailed } from './errors.ts';
import { quickArgs, quickLine } from './utils/quick.ts';
import type { Opened } from './utils/types.ts';

const READY_WITHIN_MS = 60_000;

export class TunnelService extends Context.Service<
  TunnelService,
  {
    readonly open: (c: Config, said: (line: string) => void) => Effect.Effect<Opened, TunnelFailed, Scope.Scope>;
  }
>()('agentlab/tunnel/TunnelService', {
  make: Effect.gen(function* making() {
    const programs = yield* Programs;
    const cloudflared = yield* TunnelCloudflaredService;

    return {
      open: (c, said) =>
        Effect.gen(function* opening() {
          const program = yield* cloudflared.ensure((line) =>
            Effect.sync(() => {
              said(line);
            }),
          );
          const state = { address: '', registered: false };
          const ready = Deferred.makeUnsafe<string>();
          let last = ''; // the last thing cloudflared said went wrong
          const following = yield* programs
            .follow(program, quickArgs(c.port), (line) => {
              said(line);
              const found = quickLine(state, line);
              if (found.error) last = found.error;
              if (found.ready) Deferred.doneUnsafe(ready, Effect.succeed(found.ready));
            })
            .pipe(Effect.mapError((e) => new TunnelFailed({ message: `${program} did not start: ${e.message}` })));
          const failedFirst = Effect.flatMap(following.ended, (ended) =>
            Effect.fail(
              new TunnelFailed({
                message:
                  ended.kind === 'error'
                    ? `${program} did not start: ${ended.message}`
                    : last || `${program} stopped (exit ${ended.code ?? 'signal'}) before it was reachable`,
              }),
            ),
          );
          const silent = Effect.sleep(READY_WITHIN_MS).pipe(
            Effect.andThen(
              Effect.suspend(() =>
                Effect.fail(
                  new TunnelFailed({
                    message: `${program} said nothing about its address in ${Math.round(READY_WITHIN_MS / 1000)} s${last ? `: ${last}` : ''}`,
                  }),
                ),
              ),
            ),
          );
          const address = yield* Effect.raceAllFirst([Deferred.await(ready), failedFirst, silent]);
          return { address, exited: Effect.asVoid(following.ended) };
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(TunnelCloudflaredService.layer));
}
