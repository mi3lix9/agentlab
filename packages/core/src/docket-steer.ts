// One more call the agent serves on the Docket link (next to docket-link.ts's toAgent): the owner's plain comment on an
// issue whose run is working reaches that run's chat, like a message in it. Served by apps/accounts.
import { z } from 'zod';
import { call } from './rpc.ts';

export const toAgentSteer = {
  steer: call({
    method: 'POST',
    path: 'steer',
    input: z.object({ runId: z.string().min(1).max(100), text: z.string().max(20_000), by: z.string() }),
    output: z.object({ taken: z.boolean() }), // false: no chat of the run works right now
  }),
} as const;
