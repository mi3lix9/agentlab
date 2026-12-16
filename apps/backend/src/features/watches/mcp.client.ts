// The connectors' MCP servers a watch's checks read, kept open between calls (utils/mcp-pool.ts); this holds the timer
// that closes the ones left unused.
import { Context, Effect, Layer } from 'effect';
import { McpPool, type Mcp, type Opener, type Spec } from './utils/mcp-pool.ts';

export class WatchesMcpClient extends Context.Service<
  WatchesMcpClient,
  {
    // a pool over the connectors `specFor` names (`opener` is how a transport opens; stdio by default)
    readonly pool: (specFor: (server: string) => Spec | 'not_signed_in' | undefined, opener?: Opener) => Mcp;
  }
>()('agentlab/watches/WatchesMcpClient', {
  make: Effect.sync(() => ({
    pool: (specFor, opener) =>
      new McpPool(
        specFor,
        (run, ms) => {
          const timer = setInterval(run, ms);
          timer.unref();
          return () => {
            clearInterval(timer);
          };
        },
        opener,
      ),
  })),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
