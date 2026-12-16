// What the agent-link calls service does with a call that never reached its agent, run at once over a test world's Ctx.
import { Effect } from 'effect';
import type { DispatchData } from '#backend/src/core/utils/docket-jobs.ts';
import type { Ctx } from './ctx.ts';

export const unreached = (ctx: Ctx, call: DispatchData, why: string) =>
  Effect.runPromise(ctx.services.agentLinkCalls.unreached(call, why));
export const retrying = (ctx: Ctx, call: DispatchData) => Effect.runPromise(ctx.services.agentLinkCalls.retrying(call));
