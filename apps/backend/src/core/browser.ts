// Whether the agent's browser view (noVNC) is up.
import { edge } from '@agentlab/platform/io/edge';
import { Context, Effect, Layer } from 'effect';

export interface BrowserApi {
  up(port?: number): Effect.Effect<boolean>;
}

export class Browser extends Context.Service<Browser, BrowserApi>()('agentlab/Browser') {
  static make(): BrowserApi {
    return {
      up: (port = 6080) =>
        Effect.tryPromise({
          try: () => Bun.connect({ hostname: '127.0.0.1', port, socket: { data: () => undefined } }),
          catch: () => false as const,
        }).pipe(
          // a port that swallows the connection (the host's own networking) must not hang the summary
          Effect.timeoutOrElse({ duration: 300, orElse: () => Effect.fail(false as const) }),
          Effect.flatMap((socket) =>
            Effect.sync(() => {
              socket.end();
            }),
          ),
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        ),
    };
  }

  static layer: Layer.Layer<Browser> = Layer.sync(Browser, () => Browser.make());
}

const browser = Browser.make();

export const browserUp = (port = 6080): Promise<boolean> => edge.promise(browser.up(port));
