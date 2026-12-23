// The model tiers: positions in a provider's regular line among the models T3 reports, never the model above the line.
// The fixtures are a Claude, a Codex and an unknown provider; a new version in the manifest moves the tiers with no
// code change, and a new family never does.
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_SETTINGS, ModelSettings, Resolved, levelOf } from '@agentlab/core/models';
import { modelArgs, modelId } from '#packages/t3/src/models.ts';
import { chooseTiers, factsOf, resetTiers, scaleOf, type InstanceFacts } from '#packages/t3/src/tiers.ts';
import {
  CLAUDE,
  CLAUDE_ORDER,
  CODEX,
  CODEX_ORDER,
  GEMINI,
  GEMINI_ORDER,
  listing,
  manifestFile,
  option,
  tiersOf,
} from '#tests/support/t3-models.ts';

const root = mkdtempSync(join(tmpdir(), 't3-tiers-'));
let n = 0;

afterEach(resetTiers);
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const modelsOf = (f: InstanceFacts) => {
  const r = tiersOf(f);
  return [r.tiers.quick.model, r.tiers.standard.model, r.tiers.deep.model];
};

describe('the tiers are positions in the provider’s regular line; the model above it is never a tier', () => {
  test('Claude: the top model is listed first and is not deep; deep is the regular line’s strongest', () => {
    expect(modelsOf(CLAUDE)).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5']);
    expect(tiersOf(CLAUDE).top?.model).toBe('claude-fable-5-2');
  });

  test('Codex: its line is the tiers; a model its line does not name is listed but never a tier', () => {
    expect(modelsOf(CODEX)).toEqual(['gpt-6-luna', 'gpt-6.1-sol', 'gpt-6-astra']);
    const r = tiersOf(CODEX);
    expect(r.top).toBeNull();
    expect(r.models.filter((m) => m.role === null).map((m) => m.model)).toEqual(CODEX_ORDER.slice(3));
  });

  test('an unknown provider has no line: the strongest is deep, its fast variants are quick at most, never standard', () => {
    expect(modelsOf(GEMINI)).toEqual(['gemini-3.8-flash-low', 'gemini-4-argon', 'gemini-4-carbon']);
    expect(tiersOf(GEMINI).top).toBeNull();
  });

  test('a brand-new family at the top of a provider with a line never becomes a tier', () => {
    for (const base of [CLAUDE, CODEX]) {
      const fresh = { id: `${base.driver}-zenith-9`, options: [] };
      const grown = { ...base, models: [fresh, ...base.models], order: [fresh.id, ...base.order] };
      expect(modelsOf(grown)).toEqual(modelsOf(base));
      expect(tiersOf(grown).models.find((m) => m.model === fresh.id)?.role).toBeNull();
    }
  });

  test('a new version of a family moves its tier; the older one stops being it', () => {
    const next = { id: 'claude-opus-5-6', options: CLAUDE.models[0]?.options ?? [] };
    const after = {
      ...CLAUDE,
      models: [...CLAUDE.models, next],
      order: [CLAUDE_ORDER[0] ?? '', next.id, ...CLAUDE_ORDER.slice(1)],
    };
    expect(modelsOf(after)[2]).toBe('claude-opus-5-6');
    expect(tiersOf(after).top?.model).toBe('claude-fable-5-2');
  });

  test('only the top model reported: every tier is T3’s default, never the top model', () => {
    const facts = {
      ...CLAUDE,
      models: CLAUDE.models.filter((m) => m.id === 'claude-fable-5-2'),
      order: ['claude-fable-5-2'],
      textGeneration: '',
      defaultModel: 'claude-opus-5-5',
    };
    expect(modelsOf(facts)).toEqual(['claude-opus-5-5', 'claude-opus-5-5', 'claude-opus-5-5']);
    expect(tiersOf(facts).top?.model).toBe('claude-fable-5-2');
  });

  test('the owner’s pin of the top model is the one way it becomes a tier', () => {
    const pinned = tiersOf({ ...CLAUDE, pins: { deep: { model: 'claude-fable-5-2', effort: 'high' } } });
    expect(pinned.tiers.deep).toMatchObject({ model: 'claude-fable-5-2', level: 'high' });
    expect(pinned.auto.deep).toBe(false);
    expect(pinned.tiers.standard.model).toBe('claude-sonnet-5-5');
  });

  test('a tier whose family is not reported falls back down, never up', () => {
    const without = (word: string): InstanceFacts => ({
      ...CLAUDE,
      models: CLAUDE.models.filter((m) => !m.id.includes(word)),
      order: CLAUDE.order.filter((id) => !id.includes(word)),
      textGeneration: '',
    });
    expect(modelsOf(without('opus'))).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-sonnet-5-5']);
    expect(modelsOf(without('sonnet'))).toEqual(['claude-haiku-5-5', 'claude-haiku-5-5', 'claude-opus-5-5']);
    expect(modelsOf(without('haiku'))).toEqual(['claude-sonnet-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5']);
  });

  test('one model is every tier; none is nothing', () => {
    const only = { id: 'claude-opus-5-5', options: [] };
    expect(modelsOf({ ...CLAUDE, models: [only], order: [only.id], textGeneration: '' })).toEqual([
      only.id,
      only.id,
      only.id,
    ]);
    expect(chooseTiers({ ...CLAUDE, models: [], order: [] })).toBeUndefined();
  });

  test('without a line, a model the manifest does not list ranks last, as the weakest; a new top model is deep', () => {
    const extra = { id: 'gemini-new-experimental', options: [] };
    expect(modelsOf({ ...GEMINI, models: [...GEMINI.models, extra], textGeneration: '' })).toEqual([
      'gemini-new-experimental',
      'gemini-4-argon',
      'gemini-4-carbon',
    ]);
    const stronger = { id: 'gemini-5-neon', options: [] };
    const grown = { ...GEMINI, models: [...GEMINI.models, stronger], order: ['gemini-5-neon', ...GEMINI_ORDER] };
    expect(modelsOf(grown)[2]).toBe('gemini-5-neon');
  });

  test('the owner’s pins hold a tier; unpinned tiers stay derived and say auto', () => {
    const pinned = chooseTiers({
      ...CLAUDE,
      pins: { quick: { model: 'claude-sonnet-5-5', effort: 'low' } },
    });
    expect(pinned?.tiers.quick).toMatchObject({ model: 'claude-sonnet-5-5', level: 'low' });
    expect(pinned?.auto).toEqual({ quick: false, standard: true, deep: true });
    expect(pinned?.tiers.standard.model).toBe('claude-sonnet-5-5');
  });

  test('with Token efficiency mode off every tier is T3’s default model', () => {
    const off = tiersOf({ ...CLAUDE, enabled: false, pins: { quick: { model: 'claude-haiku-5-5' } } });
    expect(Object.values(off.tiers).map((t) => t.model)).toEqual([
      'claude-opus-5-5',
      'claude-opus-5-5',
      'claude-opus-5-5',
    ]);
    expect(off.auto).toEqual({ quick: true, standard: true, deep: true });
  });

  test('every model offered is listed, strongest first, with its effort levels', () => {
    expect(tiersOf(CLAUDE).models.map((m) => m.model)).toEqual(CLAUDE.order);
  });

  test('tiers an agent stored before the top model existed still read, with none', () => {
    const { top: _top, ...stored } = tiersOf(CLAUDE);
    const old = { ...stored, models: stored.models.map(({ model, effort }) => ({ model, effort })) };
    const read = Resolved.parse(old);
    expect(read.top).toBeNull();
    expect(read.models.every((m) => m.role === null && m.family === '')).toBe(true);
  });
});

describe('effort levels come from the model’s own list', () => {
  test('the levels exclude prompt words; the default is the model’s own', () => {
    const scale = tiersOf(CLAUDE).tiers.standard.effort;
    expect(scale).toEqual({ option: 'effort', levels: ['low', 'medium', 'high', 'xhigh', 'max'], default: 'high' });
  });

  test('a relative effort resolves against each model’s own list', () => {
    const t = tiersOf(CODEX).tiers.deep;
    expect(['lowest', 'default', 'highest'].map((e) => levelOf(t, e as 'lowest'))).toEqual(['low', 'medium', 'xhigh']);
    const claude = tiersOf(CLAUDE).tiers.standard;
    expect(['lowest', 'default', 'highest'].map((e) => levelOf(claude, e as 'lowest'))).toEqual(['low', 'high', 'max']);
  });

  test('a new level a model gains is a level, with no code change', () => {
    const more = {
      ...CODEX.models[0],
      options: [option('reasoningEffort', ['minimal', 'low', 'medium', 'high', 'xhigh', 'turbo'], 'low')],
    };
    const scale = scaleOf(more as never);
    expect(scale?.levels.at(0)).toBe('minimal');
    expect(scale?.levels.at(-1)).toBe('turbo');
  });

  test('a model without an effort option has no scale, and an effort asked of it is left out', () => {
    const t = tiersOf(GEMINI).tiers.deep;
    expect(t.effort).toBeNull();
    expect(levelOf(t, 'highest')).toBeUndefined();
  });

  test('a pinned level is the tier’s default; lowest and highest stay the model’s', () => {
    const t = tiersOf({ ...CLAUDE, pins: { standard: { model: 'claude-sonnet-5-5', effort: 'medium' } } }).tiers
      .standard;
    expect(levelOf(t, undefined)).toBe('medium');
    expect(levelOf(t, 'default')).toBe('medium');
    expect(levelOf(t, 'lowest')).toBe('low');
  });
});

describe('what T3 reports, put together', () => {
  function userdata(settings: unknown, manifest?: unknown): string {
    const dir = join(root, String((n += 1)), 'userdata');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings));
    if (manifest) writeFileSync(join(dir, 'model-manifest.json'), JSON.stringify(manifest));
    return dir;
  }

  test('the default’s instance, its manifest order, its text model and the live options', () => {
    const dir = userdata(
      {
        defaultModelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' },
        textGenerationModelSelection: { instanceId: 'claudeAgent', model: 'claude-haiku-5-5' },
        providerInstances: { claudeAgent: { driver: 'claudeAgent' } },
      },
      manifestFile(CLAUDE, CODEX),
    );
    const facts = factsOf(dir, listing(CLAUDE, CODEX), DEFAULT_SETTINGS);
    expect(facts && modelsOf(facts)).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5']);
  });

  test('a Codex default gets Codex’s tiers from the same rule', () => {
    const dir = userdata(
      { defaultModelSelection: { instanceId: 'codex', model: 'gpt-6-astra' } },
      manifestFile(CLAUDE, CODEX),
    );
    const facts = factsOf(dir, listing(CLAUDE, CODEX), DEFAULT_SETTINGS);
    expect(facts?.instance).toBe('codex');
    expect(facts && modelsOf(facts)).toEqual(['gpt-6-luna', 'gpt-6.1-sol', 'gpt-6-astra']);
    expect(facts && tiersOf(facts).tiers.standard.effort?.option).toBe('reasoningEffort');
  });

  test('T3 not answering: the manifest’s models and profiles stand in, and a profile hides its prompt words', () => {
    const dir = userdata({ defaultModelSelection: { instanceId: 'claudeAgent' } }, manifestFile(CLAUDE));
    const facts = factsOf(dir, undefined, DEFAULT_SETTINGS);
    const resolved = facts && tiersOf(facts);
    expect(resolved?.tiers.standard.model).toBe('claude-sonnet-5-5');
    expect(resolved?.tiers.standard.effort?.levels).not.toContain('ultrathink');
  });

  test('a new version that reaches the manifest and the live list moves its tier when both are read again', () => {
    const settings = { defaultModelSelection: { instanceId: 'codex' } };
    const before = factsOf(userdata(settings, manifestFile(CODEX)), listing(CODEX), DEFAULT_SETTINGS);
    const grown: InstanceFacts = {
      ...CODEX,
      order: ['gpt-7-astra', ...CODEX.order],
      models: [{ id: 'gpt-7-astra', options: CODEX.models[0]?.options ?? [] }, ...CODEX.models],
    };
    const after = factsOf(userdata(settings, manifestFile(grown)), listing(grown), DEFAULT_SETTINGS);
    expect(before && modelsOf(before)).toEqual(['gpt-6-luna', 'gpt-6.1-sol', 'gpt-6-astra']);
    expect(after && modelsOf(after)).toEqual(['gpt-6-luna', 'gpt-6.1-sol', 'gpt-7-astra']);
  });
});

describe('`t3 thread start` flags', () => {
  const claude = tiersOf(CLAUDE);
  const codex = tiersOf(CODEX);

  test('a tier names its provider, model and the effort asked for', () => {
    expect(modelArgs(claude, { kind: 'tier', tier: 'standard', effort: 'lowest' })).toEqual([
      '--provider',
      'claudeAgent',
      '--model',
      'claude-sonnet-5-5',
      '--option',
      'effort=low',
    ]);
    expect(modelArgs(codex, { kind: 'tier', tier: 'quick', effort: 'highest' })).toEqual([
      '--provider',
      'codex',
      '--model',
      'gpt-6-luna',
      '--option',
      'reasoningEffort=xhigh',
    ]);
  });

  test('a tier asked for no effort leaves it to the model’s own default', () => {
    expect(modelArgs(claude, { kind: 'tier', tier: 'deep' })).toEqual([
      '--provider',
      'claudeAgent',
      '--model',
      'claude-opus-5-5',
    ]);
  });

  test('the default model is named only when an effort is asked for; none reported is T3’s own', () => {
    expect(modelArgs(claude, { kind: 'default' })).toEqual([]);
    expect(modelArgs(claude, { kind: 'default', effort: 'highest' })).toEqual([
      '--provider',
      'claudeAgent',
      '--model',
      'claude-opus-5-5',
      '--option',
      'effort=max',
    ]);
    expect(modelArgs(undefined, { kind: 'tier', tier: 'standard' })).toEqual([]);
  });

  test('the model id a chat runs on', () => {
    expect(modelId(codex, { kind: 'tier', tier: 'standard' })).toBe('gpt-6.1-sol');
    expect(modelId(undefined, { kind: 'default' })).toBe('');
  });
});

test('the settings default to Token efficiency mode on, helpers standard, triage quick, reviews orchestrated', () => {
  expect(ModelSettings.parse({})).toEqual({
    enabled: true,
    uses: { helpers: 'standard', triage: 'quick', leafy: 'standard', docket: 'standard', reviews: 'orchestrator' },
    pins: {},
  });
});
