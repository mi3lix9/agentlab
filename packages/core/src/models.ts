// Model choice by tier, whatever the provider: a tier is a position among a provider's current models (T3 reports
// them), never a model's name. @agentlab/t3 resolves the tiers; callers ask for a tier and a relative effort. The
// owner's settings (Token efficiency mode, what each kind of work uses, pinned tiers) are one record per agent.
import { z } from 'zod';
import { TIERS, type Effort, type Tier } from './model-rules.ts';

export { EFFORTS, LADDER_NOTE, TIERS, USES, type Effort, type Tier, type Use } from './model-rules.ts';

// A model's effort levels, weakest first, with the option that sets them and the level it runs at unasked.
export const EffortScale = z.object({ option: z.string(), levels: z.array(z.string()).min(1), default: z.string() });
export type EffortScale = z.infer<typeof EffortScale>;

// What a tier runs: its model and effort levels, and the level the owner pinned for it (null: the model's default).
export const Chosen = z.object({ model: z.string(), effort: EffortScale.nullable(), level: z.string().nullable() });
export type Chosen = z.infer<typeof Chosen>;

// A model's place: the tier whose family it belongs to, 'top' for the family above the deep tier, null for a family
// no tier names (never picked up unless the owner pins it).
export const Role = z.enum([...TIERS, 'top']);
export type Role = z.infer<typeof Role>;

// What one provider instance runs for each tier, and its own default model. auto: nothing is pinned; each tier is the
// newest model of its family T3 reports; every one is the default model while Token efficiency mode is off. top: the
// newest model above the deep tier, which only a pin or the deep tier's request for advice puts to work.
export const Resolved = z.object({
  instance: z.string(),
  driver: z.string(),
  default: Chosen.nullable(),
  tiers: z.object({ quick: Chosen, standard: Chosen, deep: Chosen }),
  auto: z.object({ quick: z.boolean(), standard: z.boolean(), deep: z.boolean() }),
  top: Chosen.nullable().default(null),
  // every model the provider offers now, strongest first, with its effort levels: what a pin picks from
  models: z.array(
    z.object({
      model: z.string(),
      effort: EffortScale.nullable(),
      role: Role.nullable().default(null),
      family: z.string().default(''), // the family's name ("opus"), '' when no tier names it
    }),
  ),
});
export type Resolved = z.infer<typeof Resolved>;

const Pin = z.object({ model: z.string().min(1), effort: z.string().min(1).optional() });
export type Pin = z.infer<typeof Pin>;

// Per agent, in Accounts' models feature: the one source the hub reads and writes.
export const ModelSettings = z.object({
  enabled: z.boolean().default(true), // Token efficiency mode: off, everything runs on the agent's default model
  uses: z
    .object({
      helpers: z.enum(TIERS).default('standard'), // delegates, subagents, child threads, workflow steps
      triage: z.enum(TIERS).default('quick'), // classify, sort, short checks
      leafy: z.enum(TIERS).default('standard'), // the companions' tasks
      docket: z.enum(TIERS).default('standard'), // Docket runs
      // orchestrator: the deep tier leads and delegates down; ladder: sized on the cheap ladder, the standard tier leads
      reviews: z.enum(['orchestrator', 'ladder', ...TIERS]).default('orchestrator'),
    })
    .prefault({}),
  // 2 once saved with orchestrator as the reviews default; a file without it was written when 'ladder' was the default
  version: z.literal(2).optional(),
  // a model (and effort level) pinned to a tier, by provider instance
  pins: z.record(z.string(), z.partialRecord(z.enum(TIERS), Pin)).default({}),
});
export type ModelSettings = z.infer<typeof ModelSettings>;
export const DEFAULT_SETTINGS: ModelSettings = ModelSettings.parse({ version: 2 });

// The effort level a relative effort means for a model; the tier's own (its pinned level, else the model's default)
// when none is asked for.
export function levelOf(chosen: Chosen, effort: Effort | undefined): string | undefined {
  const scale = chosen.effort;
  if (!scale) return undefined;
  if (effort === 'lowest') return scale.levels[0];
  if (effort === 'highest') return scale.levels.at(-1);
  return chosen.level ?? (effort === 'default' ? scale.default : undefined);
}

// Settings stored before tiers named a Claude model or an absolute effort: each maps to its tier and relative effort.
const LEGACY_TIER: Record<string, Tier> = { haiku: 'quick', sonnet: 'standard', opus: 'deep' };
const LEGACY_EFFORT: Record<string, Effort> = { low: 'lowest', medium: 'default', high: 'highest' };

// A stored model name as its tier ('claude-opus-5-5' and 'opus' are deep); other values pass through.
export function tierOfStored(value: unknown): unknown {
  if (typeof value !== 'string' || (TIERS as readonly string[]).includes(value)) return value;
  const named = Object.keys(LEGACY_TIER).find((name) => value.toLowerCase().includes(name));
  return (named && LEGACY_TIER[named]) ?? value;
}

export function effortOfStored(value: unknown): unknown {
  return typeof value === 'string' ? (LEGACY_EFFORT[value] ?? value) : value;
}

// The tiers as resolved now (null: T3 reports no model yet) and the owner's settings: what the hub and the companions read.
export const ModelsView = z.object({ tiers: Resolved.nullable(), settings: ModelSettings });
export type ModelsView = z.infer<typeof ModelsView>;
