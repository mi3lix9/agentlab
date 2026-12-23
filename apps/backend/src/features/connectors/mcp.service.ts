// The one pool of the agent's connectors: the watches' checks and the sign-in keeper share it, so a connector has one
// mcp-remote process at a time (utils/mcp-pool.ts).
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { ConnectorsMcpClient } from './mcp.client.ts';
import { specOf, type Mcp } from './utils/mcp-pool.ts';

export class ConnectorsMcpService extends Context.Service<ConnectorsMcpService, Mcp>()(
  'agentlab/connectors/ConnectorsMcpService',
  {
    make: Effect.gen(function* make() {
      const ctx = yield* AgentCtx;
      const client = yield* ConnectorsMcpClient;
      return client.pool((server) => specOf(ctx, server));
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(ConnectorsMcpClient.layer));
}
