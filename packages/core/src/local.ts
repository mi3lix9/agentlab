// agentlab-local's words as Zod, for what it reads back (its saved setup) and what it and the hub's relay say to each
// other; the plain values are in local-rules.ts.
import { z } from 'zod';
import { COMPUTER_ID, CONNECTOR_NAME, LOCAL_LEVELS, PAIRING_CODE, QUICK_TUNNEL } from './local-rules.ts';

export * from './local-rules.ts';

export const LocalLevelSchema = z.enum(LOCAL_LEVELS);

export const ComputerToken = z.string().regex(/^[0-9a-f]{64}$/);

// POST /local/pair: the one-time code from the hub's sheet. A token is sent only by an install that had one before the
// relay existed, so its connector keeps working.
export const PairRequest = z.object({
  code: z.string().regex(PAIRING_CODE),
  agent: z.string().min(1).max(64),
  name: z.string().regex(CONNECTOR_NAME),
  token: ComputerToken.optional(),
});
export type PairRequest = z.infer<typeof PairRequest>;

export const Paired = z.object({ id: z.string().regex(COMPUTER_ID), token: ComputerToken });
export type Paired = z.infer<typeof Paired>;

// POST /local/<id>/report (bearer: the computer's token), on every tunnel start and then every minute. `why` is the
// last check's complaint, empty while the computer answers through the relay; `token` rotates the computer's token.
export const ReportRequest = z.object({
  url: z.string().regex(QUICK_TUNNEL),
  why: z.string().max(300).default(''),
  token: ComputerToken.optional(),
});
export type ReportRequest = z.infer<typeof ReportRequest>;
