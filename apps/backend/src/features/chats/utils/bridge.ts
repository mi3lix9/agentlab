// The companion bridge's rules that need no I/O: what it is given to run, and the model a chat it starts runs on.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { bridge } from '@agentlab/core/bridge';
import type { Effort, ModelSettings } from '@agentlab/core/models';
import type { Model } from '@agentlab/t3';
import type { Context } from 'effect';
import type { ChatsService } from '@/features/chats/service.ts';
import type { ModelsService } from '@/features/models/index.ts';
import type { ReviewsRunService, ReviewsService } from '@/features/reviews/index.ts';
import type { WaitsService } from '@/features/waits/index.ts';

export interface BridgeDeps {
  features: {
    chats: Context.Service.Shape<typeof ChatsService>;
    waits: Context.Service.Shape<typeof WaitsService>;
    models: Context.Service.Shape<typeof ModelsService>;
    reviews: Context.Service.Shape<typeof ReviewsService>;
    runReviews: Context.Service.Shape<typeof ReviewsRunService>;
  };
  // the release job of a finished review's chat, queued on the agent's queue
  releasing: (thread: string) => Promise<void>;
  // when the agent's model login was last written (epoch ms, 0: none)
  changedAt: () => number;
  // routes of other features served under a companion's key, given the companion a request is from (PR watches)
  also?: ((scope: FastifyInstance, caller: (req: FastifyRequest) => string) => void) | undefined;
}

export type StartInput = z.output<typeof bridge.start.input>;

// default: T3's default model; leafy: the owner's tier for tasks; else the tier asked for.
export function modelOf(settings: ModelSettings, tier: StartInput['tier'], effort: Effort | undefined): Model {
  if (tier === 'default') return { kind: 'default', effort };
  return { kind: 'tier', tier: tier === 'leafy' ? settings.uses.leafy : tier, effort };
}
