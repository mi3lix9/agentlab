// The connectors' MCP servers reached from code (utils/mcp-pool.ts), kept open between calls; this holds the timer that
// closes the ones left unused.
import { Context, Effect, Layer } from 'effect';
import { McpPool, type Mcp, type Opener, type Spec } from './utils/mcp-pool.ts';

export class ConnectorsMcpClient extends Context.Service<
  ConnectorsMcpClient,
  {
    // a pool over the connectors `specFor` names (`opener` is how a transport opens; stdio by default)
    readonly pool: (specFor: (server: string) => Spec | 'not_signed_in' | undefined, opener?: Opener) => Mcp;
  }
>()('agentlab/connectors/ConnectorsMcpClient', {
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
