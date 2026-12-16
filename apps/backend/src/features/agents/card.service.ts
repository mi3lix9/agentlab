// The card's parts that the agent's other features know, given by the Accounts entry.
import { Context, Layer, type Effect } from 'effect';
import type { CardParts } from './utils/summary.ts';

export interface Card {
  readonly parts: Effect.Effect<CardParts>;
}

export class AgentsCardService extends Context.Service<AgentsCardService, Card>()('agentlab/agents/AgentsCardService') {
  static make(parts: Effect.Effect<CardParts>): Card {
    return { parts };
  }

  static layer(parts: Effect.Effect<CardParts>): Layer.Layer<AgentsCardService> {
    return Layer.succeed(AgentsCardService, AgentsCardService.make(parts));
  }
}
