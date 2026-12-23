// Fixtures of what T3 reports about models: its live listing (`orchestrator_capabilities`) and its model manifest, for
// a Claude, a Codex and a Gemini-like provider, and the tiers derived from each. Model names live here only.
import { DEFAULT_SETTINGS, type ModelsView, type Resolved } from '@agentlab/core/models';
import { chooseTiers, type InstanceFacts, type ModelFacts, type OptionFacts } from '#packages/t3/src/tiers.ts';

export const option = (id: string, values: unknown[], def?: unknown): OptionFacts => ({
  id,
  values,
  ...(def === undefined ? {} : { default: def }),
});

const model = (id: string, options: OptionFacts[], hidden: string[] = []): ModelFacts => ({
  id,
  options,
  hidden: new Set(hidden),
});

// Claude: four current models, the manifest listing them strongest first; its effort option has prompt words to hide.
const CLAUDE_EFFORT = ['low', 'medium', 'high', 'xhigh', 'max', 'ultrathink'];
export const CLAUDE_ORDER = ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];
export const CLAUDE: InstanceFacts = {
  instance: 'claudeAgent',
  driver: 'claudeAgent',
  order: CLAUDE_ORDER,
  textGeneration: 'claude-haiku-5-5',
  defaultModel: 'claude-opus-5-5',
  models: [
    model('claude-opus-5-5', [option('effort', CLAUDE_EFFORT, 'medium')], ['ultrathink']),
    model('claude-sonnet-5-5', [option('effort', CLAUDE_EFFORT, 'high')], ['ultrathink']),
    model('claude-fable-5-2', [option('effort', CLAUDE_EFFORT, 'medium')], ['ultrathink']),
    model('claude-haiku-5-5', [option('effort', CLAUDE_EFFORT, 'medium')], ['ultrathink']),
  ],
};

// Codex: five current models and no text generation model; its effort option is named differently.
const CODEX_EFFORT = ['low', 'medium', 'high', 'xhigh'];
export const CODEX_ORDER = [
  'gpt-6-astra',
  'gpt-6.1-sol',
  'gpt-6-luna',
  'gpt-daybreak-blue-latest',
  'gpt-daybreak-red-latest',
];
export const CODEX: InstanceFacts = {
  instance: 'codex',
  driver: 'codex',
  order: CODEX_ORDER,
  defaultModel: 'gpt-6-astra',
  models: CODEX_ORDER.map((id) => model(id, [option('reasoningEffort', CODEX_EFFORT, 'medium')])),
};

// A provider whose weakest models are flash variants: they never become the standard tier.
export const GEMINI_ORDER = [
  'gemini-4-carbon',
  'gemini-4-argon',
  'gemini-3.8-flash',
  'gemini-3.8-flash-high',
  'gemini-3.8-flash-low',
];
export const GEMINI: InstanceFacts = {
  instance: 'antigravity',
  driver: 'antigravity',
  order: GEMINI_ORDER,
  models: GEMINI_ORDER.map((id) => model(id, [])),
};

export const tiersOf = (facts: InstanceFacts): Resolved => {
  const resolved = chooseTiers(facts);
  if (!resolved) throw new Error('the fixture has no models');
  return resolved;
};

// T3's live listing (`orchestrator_capabilities`) for these instances.
export function listing(...instances: InstanceFacts[]): unknown {
  return {
    providers: instances.map((i) => ({
      providerInstanceId: i.instance,
      driverKind: i.driver,
      models: i.models.map((m) => ({ id: m.id, options: m.options })),
    })),
  };
}

// T3's model manifest: each driver's current models strongest first, and per model a profile with its options.
export function manifestFile(...instances: InstanceFacts[]): unknown {
  return {
    fetchedAtMs: 1,
    manifest: {
      version: 1,
      currentModels: Object.fromEntries(instances.map((i) => [i.driver, i.order])),
      providers: Object.fromEntries(
        instances.map((i) => [
          i.driver,
          {
            models: i.models.map((m) => ({ slug: m.id, status: 'current', profile: m.id })),
            profiles: Object.fromEntries(
              i.models.map((m) => [
                m.id,
                {
                  capabilities: {
                    optionDescriptors: m.options.map((o) => ({
                      id: o.id,
                      type: 'select',
                      options: o.values.map((v) => ({ id: v, ...(v === o.default ? { isDefault: true } : {}) })),
                      ...(m.hidden?.size ? { promptInjectedValues: [...m.hidden] } : {}),
                    })),
                  },
                },
              ]),
            ),
          },
        ]),
      ),
    },
  };
}

// What the agent's Accounts reports for a Claude agent: its tiers and the owner's settings (the defaults, or what
// reviews use: 'ladder', a fixed tier).
export const claudeView = (reviews?: ModelsView['settings']['uses']['reviews']): ModelsView => ({
  tiers: tiersOf(CLAUDE),
  settings: reviews ? { ...DEFAULT_SETTINGS, uses: { ...DEFAULT_SETTINGS.uses, reviews } } : DEFAULT_SETTINGS,
});
