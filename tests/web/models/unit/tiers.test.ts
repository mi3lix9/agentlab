import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type Chosen, type ModelSettings, type Resolved } from '@agentlab/core/models';
import { placeOf } from '@/shared/utils/places';
import { effortOptions, pinned, runLine, tierWhy, topNote } from '@/features/models/utils/tiers';

const scale = { option: 'effort', levels: ['low', 'medium', 'high'], default: 'medium' };
const chosen = (over: Partial<Chosen> = {}): Chosen => ({ model: 'm-1', effort: scale, level: null, ...over });

describe('what a tier runs', () => {
  it('says its model and the effort level it runs at', () => {
    expect(runLine(chosen())).toBe('m-1 ·\u00A0medium');
    expect(runLine(chosen({ level: 'low' }))).toBe('m-1 ·\u00A0low');
    expect(runLine(chosen({ effort: null }))).toBe('m-1');
  });

  it('lists a model’s own effort levels after its default', () => {
    const models = [
      { model: 'm-1', effort: scale, role: null, family: '' },
      { model: 'm-2', effort: null, role: null, family: '' },
    ];
    expect(effortOptions(models, 'm-1')).toEqual([
      { value: '', label: 'Default (medium)' },
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
    ]);
    expect(effortOptions(models, 'm-2')).toEqual([{ value: '', label: 'Default' }]);
  });
});

describe('why a tier runs what it does', () => {
  const entry = (model: string, role: Resolved['models'][number]['role'], family: string) => ({
    model,
    effort: null,
    role,
    family,
  });
  const tiers = (over: Partial<Resolved> = {}): Resolved => ({
    instance: 'p',
    driver: 'p',
    default: null,
    tiers: {
      quick: chosen({ model: 'p-small-1' }),
      standard: chosen({ model: 'p-mid-1' }),
      deep: chosen({ model: 'p-big-1' }),
    },
    auto: { quick: true, standard: true, deep: true },
    top: chosen({ model: 'p-peak-1' }),
    models: [
      entry('p-peak-1', 'top', 'peak'),
      entry('p-big-1', 'deep', 'big'),
      entry('p-mid-1', 'standard', 'mid'),
      entry('p-small-1', 'quick', 'small'),
      entry('p-new-1', null, ''),
    ],
    ...over,
  });

  it('names the family a tier runs and the tier it is for', () => {
    expect(tierWhy(tiers(), 'deep')).toBe('Big: the deep tier');
    expect(tierWhy(tiers(), 'quick')).toBe('Small: the quick tier');
  });

  it('says a pick is yours, whatever model it is, and names a model by its id when no family names it', () => {
    const picked = tiers({ auto: { quick: true, standard: true, deep: false } });
    picked.tiers.deep = chosen({ model: 'p-peak-1' });
    expect(tierWhy(picked, 'deep')).toBe('Peak: picked by you');
    picked.tiers.deep = chosen({ model: 'p-new-1' });
    expect(tierWhy(picked, 'deep')).toBe('p-new-1: picked by you');
  });

  it('says when a tier stands in for a family the provider does not report', () => {
    const fallback = tiers();
    fallback.tiers.deep = chosen({ model: 'p-mid-1' });
    expect(tierWhy(fallback, 'deep')).toBe('Mid: stands in, no deep model reported');
  });

  it('a provider with no line says what a tier is by its position, and the top note names the model it is given', () => {
    const plain = tiers({ models: [entry('p-big-1', null, '')], top: null });
    expect(tierWhy(plain, 'deep')).toBe('p-big-1: the deep tier');
    expect(topNote('Peak')).toContain('Peak is not a tier and has its own usage limit');
    expect(topNote('Peak')).toContain('Only the deep tier can ask it, for advice');
  });
});

describe('pinning a tier', () => {
  const pin = { model: 'm-2', effort: 'high' };

  it('pins a model and effort for the provider and keeps its other pins', () => {
    const first = pinned(DEFAULT_SETTINGS, 'claude', 'quick', pin);
    const both = pinned(first, 'claude', 'deep', { model: 'm-3', effort: '' });
    expect(both.pins).toEqual({ claude: { quick: pin, deep: { model: 'm-3' } } });
  });

  it('sets a tier back to auto, and drops a provider with no pins left', () => {
    const settings: ModelSettings = { ...DEFAULT_SETTINGS, pins: { claude: { quick: pin }, codex: { deep: pin } } };
    expect(pinned(settings, 'claude', 'quick', null).pins).toEqual({ codex: { deep: pin } });
  });

  it('leaves what each kind of work uses alone', () => {
    const settings = { ...DEFAULT_SETTINGS, enabled: false };
    expect(pinned(settings, 'claude', 'quick', pin)).toMatchObject({ enabled: false, uses: settings.uses });
  });
});

describe('where the Models page sits', () => {
  it('belongs to Agents with the agent it is opened from, not to Companions', () => {
    expect(placeOf('/agents/admin/models')).toBe('agents');
    expect(placeOf('/agents/admin/accounts')).toBe('agents');
    expect(placeOf('/agents/admin/scout')).toBe('companions');
  });
});
