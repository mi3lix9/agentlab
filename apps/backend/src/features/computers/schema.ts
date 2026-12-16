// A computer an agent uses through agentlab-local, as <data>/computers/<agent>.json keeps it: the token its connector and
// the relay share, its pairing code while one waits, and the quick-tunnel address it last reported.
import { z } from 'zod';
import { COMPUTER_ID } from '@agentlab/core/local-rules';
import { ComputerToken } from '@agentlab/core/local';
import { isRecord } from '@agentlab/platform/utils/json';
import { SECOND_MS } from '@agentlab/platform/utils/time';

// A file written before the times were ms keeps `seen` and `pairing.expires` in epoch seconds: read as `seenMs` and
// `pairing.expiresMs`, and written so on the next save.
function legacyTimes(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const { seen, pairing, ...rest } = raw;
  const out: Record<string, unknown> = { ...rest };
  if (out['seenMs'] === undefined && typeof seen === 'number') out['seenMs'] = Math.round(seen * SECOND_MS);
  if (isRecord(pairing)) {
    const { expires, ...code } = pairing;
    out['pairing'] =
      code['expiresMs'] === undefined && typeof expires === 'number'
        ? { ...code, expiresMs: Math.round(expires * SECOND_MS) }
        : code;
  } else if (pairing !== undefined) out['pairing'] = pairing;
  return out;
}

export const Stored = z.preprocess(
  legacyTimes,
  z.object({
    id: z.string().regex(COMPUTER_ID),
    agent: z.string(),
    paired: z.boolean(), // a computer redeemed a code: until then the token is only the hub's
    name: z.string().default(''),
    token: ComputerToken,
    url: z.string().default(''), // the quick tunnel it last reported, without a path
    seenMs: z.number().default(0), // its last report (epoch ms)
    why: z.string().default(''),
    pairing: z.object({ code: z.string(), expiresMs: z.number() }).nullable().default(null),
  }),
);
export type Stored = z.infer<typeof Stored>;
