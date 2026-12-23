// The agent's QA kits as its Accounts app answers for them and the hub shows them (the owner's alone).
import { z } from 'zod';

export const QA_KIT_RUNS = ['making', 'failed', 'ended'] as const;
export type QaKitRunState = (typeof QA_KIT_RUNS)[number];

export const QaKit = z.object({
  repo: z.string(), // owner/name
  reviews: z.number().int(), // old reviews there are to learn from
  // the live kit; null: none. reviews and upSeconds are null for a kit from before kit.json
  kit: z
    .object({
      made: z.number(), // epoch ms
      reviews: z.number().int().nullable(),
      upSeconds: z.number().nullable(),
      tools: z.array(z.object({ file: z.string(), what: z.string() })),
    })
    .nullable(),
  // the last chat that made it, if one ran
  run: z
    .object({
      state: z.enum(QA_KIT_RUNS),
      since: z.number(), // epoch ms
      why: z.string(), // why it failed ('' otherwise)
      chat: z.string(), // the chat's link ('' while it has none)
    })
    .nullable(),
});
export type QaKit = z.infer<typeof QaKit>;

export const QaKits = z.object({ repos: z.array(QaKit) });
export type QaKits = z.infer<typeof QaKits>;

export const QA_KIT_ACTIONS = ['make', 'stop'] as const;
export const QaKitAct = z.object({ action: z.enum(QA_KIT_ACTIONS), repo: z.string().min(3).max(200) });
export type QaKitAct = z.infer<typeof QaKitAct>;
