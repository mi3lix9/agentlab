// What the running instance says about itself (running.json): how `status`, `stop` and a starting CLI learn about the
// background process.
import { z } from 'zod';

export const RunningSchema = z.object({
  pid: z.int(),
  startedAt: z.number(),
  phase: z.enum(['starting', 'up', 'failed']),
  address: z.string().default(''), // the connector address (the hub's relay), once checked
  tunnel: z.string().default(''), // the quick tunnel it reports to the hub now
  error: z.string().default(''), // why it could not start
  check: z.object({ ok: z.boolean(), why: z.string(), at: z.number() }).nullable().default(null),
});
export type Running = z.infer<typeof RunningSchema>;
