// Whether the agent has a companion bot, as the watches ask it. The accounts entry provides it from the companions' records.
import { Context, Layer } from 'effect';

export interface BotsApi {
  readonly has: () => boolean;
}

export class AgentBots extends Context.Service<AgentBots, BotsApi>()('agentlab/AgentBots') {
  static layer(bots: BotsApi): Layer.Layer<AgentBots> {
    return Layer.succeed(AgentBots, bots);
  }
}
