// The model tiers and the kinds of work without Zod, so the web app can list them too. models.ts builds its schemas on these.

// quick: triage (classify, sort, short checks); standard: helpers and most tasks; deep: only where the owner asks or a
// ladder escalates.
export const TIERS = ['quick', 'standard', 'deep'] as const;
export type Tier = (typeof TIERS)[number];

// The ladder, in words, for the Models page and the agent's instructions. The top model sits above the deep tier with a
// limit of its own, so it is never a tier, a default or a fallback; only the owner's pin puts a whole tier on it.
export const LADDER_NOTE =
  'Quick sizes the work and standard does it. Only standard can ask for deep, with a reason; only deep can ask the top model, for advice alone, in an extreme case and once per run. Every climb is recorded.';

// A reasoning effort relative to the model's own levels (T3 lists them, and their number differs by model).
export const EFFORTS = ['lowest', 'default', 'highest'] as const;
export type Effort = (typeof EFFORTS)[number];

// The kinds of work, and the tier each starts on. Reviews climb a ladder (quick sizes it, then standard, then deep when
// it must) unless the owner fixes one tier for them.
export const USES = ['helpers', 'triage', 'leafy', 'docket', 'reviews'] as const;
export type Use = (typeof USES)[number];
