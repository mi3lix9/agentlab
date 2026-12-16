// The service's links to the agents: one per agent in cluster.json, dialled from here. Calls to an agent go through the
// live link's client; with none, they fail as unreachable and their job tries again.
import type { ClusterJson } from '@agentlab/platform/cluster';
import { Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import { AgentLinkController } from './controller.ts';
import { AgentUnreachable } from './errors.ts';
import { AgentLinkDialClient, type AgentClient, type Dial, type LinkDeps } from './link.client.ts';
import { AgentLinkOptions } from './utils/options.ts';

export interface LinksApi {
  // dials every agent of the cluster; a removed agent's link closes, a changed one's is dialled again
  readonly sync: (cluster: ClusterJson) => void;
  // the live link's client; none: the call fails as unreachable, so its job tries again
  readonly clientOf: (agent: string) => Effect.Effect<AgentClient, AgentUnreachable>;
  readonly states: () => Record<string, string>;
  readonly stop: () => void;
}

export class AgentLinkService extends Context.Service<AgentLinkService, LinksApi>()(
  'agentlab/agent-link/AgentLinkService',
  {
    make: Effect.gen(function* make() {
      const { log } = yield* DocketBase;
      const opts = yield* AgentLinkOptions;
      const dialing = yield* AgentLinkDialClient;
      const controller = yield* AgentLinkController;
      const dialers = new Map<string, Dial>();
      const deps: LinkDeps = { log, opts, serve: controller.handlers };
      return {
        sync: (cluster) => {
          const want = new Map(cluster.agents.map((a) => [a.id, a]));
          for (const [id, d] of dialers) {
            if (!want.has(id)) {
              d.stop();
              dialers.delete(id);
            }
          }
          for (const [id, agent] of want) if (!dialers.has(id)) dialers.set(id, dialing.dial(deps, agent));
        },
        clientOf: (agent) => {
          const client = dialers.get(agent)?.client;
          return client
            ? Effect.succeed(client)
            : Effect.fail(new AgentUnreachable({ message: `${agent} is not reachable` }));
        },
        states: () => Object.fromEntries([...dialers].map(([id, d]) => [id, d.state])),
        stop: () => {
          for (const d of dialers.values()) d.stop();
          dialers.clear();
        },
      } satisfies LinksApi;
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(AgentLinkDialClient.layer, AgentLinkController.layer)),
  );
}
