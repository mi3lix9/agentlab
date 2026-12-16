// The model tiers of a provider instance, from what T3 reports: the instance and driver from T3's settings, the
// driver's current models in T3's model manifest (strongest first), and each model's options (its effort levels and
// default) from T3's live listing, or the manifest's profiles when T3 is not answering. A tier is a position in the
// provider's regular model line, so a new version moves it with no code change; a model above that line (LINES) is the
// top model, never a tier, and a family the line does not name never becomes one (the owner pins it).
import { statSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_SETTINGS,
  type Chosen,
  type EffortScale,
  type ModelSettings,
  type Pin,
  type Resolved,
  type Role,
  type Tier,
  TIERS,
} from '@agentlab/core/models';
import { asRecord, asScalarString as str, isRecord } from '@agentlab/platform/utils/json';
import { Effect } from 'effect';
import * as cli from './cli.ts';
import { manifest, settings, type Json } from './runtime.ts';

export interface OptionFacts {
  id: string;
  values: unknown[];
  default?: unknown;
}

export interface ModelFacts {
  id: string;
  options: OptionFacts[];
  hidden?: ReadonlySet<string>; // effort levels that are aliases or prompt words, never a level to pick
}

export interface InstanceFacts {
  instance: string;
  driver: string;
  models: ModelFacts[]; // the ones the provider offers
  order: string[]; // the driver's current models, strongest first (the manifest's)
  textGeneration?: string; // T3's text generation model when it runs on this instance
  defaultModel?: string; // T3's default model on this instance
  enabled?: boolean; // Token efficiency mode (on unless said otherwise)
  pins?: Partial<Record<Tier, Pin>>; // what the owner pinned
}

// What T3 does not say about a provider, by driver: the families of its regular line (a word in the model's id, one per
// tier) and the family above that line, which has a limit of its own (`top`). A provider not listed here, or none of
// whose line is reported, has no line: its tiers are positions among its models, and the strongest is deep.
interface Line {
  quick: string;
  standard: string;
  deep: string;
  top?: string;
}
const LINES: Record<string, Line> = {
  claudeAgent: { quick: 'haiku', standard: 'sonnet', deep: 'opus', top: 'fable' },
  codex: { quick: 'luna', standard: 'sol', deep: 'astra' },
};

const ROLES: Role[] = ['top', 'deep', 'standard', 'quick'];

// The role and family name of a model id on a provider's line ('' family: the line does not name it).
function familyOf(line: Line | undefined, id: string): { role: Role | null; family: string } {
  const role = line && ROLES.find((r) => line[r] && id.toLowerCase().includes(line[r]));
  return { role: role ?? null, family: (role && line[role]) || '' };
}

// A model that is a small or fast variant of another: never the standard tier, which does the real work.
const SMALL = /(^|[-_. ])(mini|nano|lite|fast|flash|spark)([-_. ]|$)/i;

// Without a line: the strongest of `ids` (strongest first) is deep, T3's text generation model or else the weakest is
// quick, and standard is the middle of what lies between them, leaning cheaper, never a small variant, else deep.
function byPosition(ids: string[], text: string | undefined): Record<Tier, string | undefined> {
  const deep = ids[0];
  const quick = text && ids.includes(text) && text !== deep ? text : ids.at(-1);
  const between = ids.filter((id) => id !== deep && id !== quick && !SMALL.test(id));
  return { quick, standard: between[Math.floor(between.length / 2)] ?? deep, deep };
}

// "claude-opus-5-5" is [5, 5], "gpt-6.1-sol" [6, 1], "gemini-3.8-flash-low" [3, 8].
const versionOf = (id: string): number[] => (/\d+(?:[-.]\d+)*/.exec(id)?.[0] ?? '0').split(/[-.]/).map(Number);

function newer(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

// The models of the newest version among `ids` (T3's order kept: strongest first).
function newest(ids: string[]): string[] {
  const top = ids.reduce<number[] | undefined>(
    (best, id) => (!best || newer(versionOf(id), best) > 0 ? versionOf(id) : best),
    undefined,
  );
  return ids.filter((id) => top && newer(versionOf(id), top) === 0);
}

// The option that sets reasoning effort: the select whose id says so.
function effortOption(m: ModelFacts): OptionFacts | undefined {
  return m.options.find(
    (o) => /effort|reasoning/i.test(o.id) && o.values.length > 0 && o.values.every((v) => typeof v === 'string'),
  );
}

export function scaleOf(m: ModelFacts | undefined): EffortScale | null {
  const option = m && effortOption(m);
  if (!m || !option) return null;
  const levels = option.values.map(str).filter((v) => !m.hidden?.has(v));
  const first = levels[0];
  if (first === undefined) return null;
  const given = str(option.default);
  return {
    option: option.id,
    levels,
    default: levels.includes(given) ? given : (levels[Math.floor((levels.length - 1) / 2)] ?? first),
  };
}

const chosen = (id: string, models: ModelFacts[], level: string | null = null): Chosen => ({
  model: id,
  effort: scaleOf(models.find((m) => m.id === id)),
  level,
});

// The tiers, once. With a line (LINES), each tier is the newest model of its family; a family T3 does not report falls
// back down (deep to standard to quick), and quick, with nothing below it, to the nearest tier above. Without one, they
// are positions among the models (byPosition). Either way the top model is never a tier, nor is a family the line does
// not name: they run only where the owner pins them (the top model also when deep asks it for advice). T3's text generation
// model (the owner's pick for small jobs) is quick when it is not the top model. With nothing to derive from, a tier is
// T3's default model. A tier the owner pinned runs what they pinned; with Token efficiency mode off every tier is T3's
// default model.
export function chooseTiers(f: InstanceFacts): Resolved | undefined {
  const byId = new Map(f.models.map((m) => [m.id, m]));
  const ranked = [
    ...f.order.flatMap((id) => byId.get(id) ?? []),
    ...f.models.filter((m) => !f.order.includes(m.id)),
  ].map((m) => m.id);
  if (ranked.length === 0) return undefined;
  const configured = LINES[f.driver];
  const placed = new Map(ranked.map((id) => [id, familyOf(configured, id)]));
  const ofRole = (role: Role): string[] => newest(ranked.filter((id) => placed.get(id)?.role === role));
  const regular = ranked.filter((id) => placed.get(id)?.role !== 'top');
  const text = f.textGeneration && regular.includes(f.textGeneration) ? f.textGeneration : undefined;
  const found: Record<Tier, string | undefined> = TIERS.some((t) => ofRole(t).length)
    ? { quick: text ?? ofRole('quick').at(-1), standard: ofRole('standard')[0], deep: ofRole('deep')[0] }
    : byPosition(regular, text);
  const at = (tier: Tier): string | undefined => {
    const i = TIERS.indexOf(tier);
    const order = [...TIERS.slice(0, i + 1).toReversed(), ...TIERS.slice(i + 1)];
    return order.map((t) => found[t]).find(Boolean);
  };
  const off = f.enabled === false;
  const pinned = (tier: Tier): Pin | undefined => (off ? undefined : f.pins?.[tier]);
  const of = (tier: Tier): Chosen => {
    const pin = pinned(tier);
    if (pin) return chosen(pin.model, f.models, pin.effort ?? null);
    const id = off ? (f.defaultModel ?? at(tier)) : (at(tier) ?? f.defaultModel);
    return chosen(id ?? ranked[0] ?? '', f.models);
  };
  const top = ofRole('top')[0];
  return {
    instance: f.instance,
    driver: f.driver,
    default: f.defaultModel ? chosen(f.defaultModel, f.models) : null,
    tiers: { quick: of('quick'), standard: of('standard'), deep: of('deep') },
    auto: { quick: !pinned('quick'), standard: !pinned('standard'), deep: !pinned('deep') },
    top: top ? chosen(top, f.models) : null,
    models: ranked.map((id) => ({
      model: id,
      effort: scaleOf(byId.get(id)),
      role: placed.get(id)?.role ?? null,
      family: placed.get(id)?.family ?? '',
    })),
  };
}

// --- what T3 reports ---------------------------------------------------------------------------------------------

interface Instance {
  id: string;
  driver: string;
  models: ModelFacts[];
}

function optionsOf(v: unknown): OptionFacts[] {
  return (Array.isArray(v) ? v : []).filter(isRecord).map((o) => ({
    id: str(o['id']),
    values: Array.isArray(o['values']) ? (o['values'] as unknown[]) : [],
    ...(o['default'] === undefined ? {} : { default: o['default'] }),
  }));
}

// T3's live listing (`orchestrator_capabilities`): its provider instances, each with the models it offers and their options.
export function instancesOf(listing: unknown): Instance[] {
  const providers =
    isRecord(listing) && Array.isArray(listing['providers']) ? listing['providers'].filter(isRecord) : [];
  return providers.map((p) => ({
    id: str(p['providerInstanceId']),
    driver: str(p['driverKind']) || str(p['providerInstanceId']),
    models: (Array.isArray(p['models']) ? p['models'].filter(isRecord) : []).map((m) => ({
      id: str(m['id']),
      options: optionsOf(m['options']),
    })),
  }));
}

// The manifest's own record of a model: its options from its profile, and the effort levels that are only aliases.
function profileOf(man: Json, driver: string, model: string): { options: OptionFacts[]; hidden: Set<string> } {
  const providers = asRecord(asRecord(man['manifest'])['providers']);
  const provider = asRecord(providers[driver]);
  const entry = (Array.isArray(provider['models']) ? provider['models'].filter(isRecord) : []).find(
    (m) => m['slug'] === model,
  );
  const profile = asRecord(asRecord(provider['profiles'])[str(entry?.['profile'])]);
  const descriptors = asRecord(profile['capabilities'])['optionDescriptors'];
  const hidden = new Set<string>();
  const options = (Array.isArray(descriptors) ? descriptors.filter(isRecord) : []).map((d) => {
    const levels = (Array.isArray(d['options']) ? d['options'].filter(isRecord) : []).map((o) => ({
      id: str(o['id']),
      isDefault: o['isDefault'] === true,
    }));
    for (const word of Array.isArray(d['promptInjectedValues']) ? d['promptInjectedValues'] : []) hidden.add(str(word));
    return {
      id: str(d['id']),
      values: levels.map((l) => l.id),
      ...(levels.some((l) => l.isDefault) ? { default: levels.find((l) => l.isDefault)?.id } : {}),
    };
  });
  for (const adapter of Object.values(asRecord(profile['adapter']))) {
    for (const alias of Object.keys(asRecord(asRecord(adapter)['effortMap']))) hidden.add(alias);
  }
  return { options, hidden };
}

const currentOf = (man: Json, driver: string): string[] => {
  const list = asRecord(asRecord(man['manifest'])['currentModels'])[driver];
  return Array.isArray(list) ? list.map(str).filter(Boolean) : [];
};

// What T3 reports of the instance a chat starts on, put together: live models with the manifest's order and aliases.
export function factsOf(
  userdata: string,
  listing: unknown,
  owner: ModelSettings,
  instance?: string,
): InstanceFacts | undefined {
  const s = settings(userdata);
  const man = manifest(userdata);
  const def = asRecord(s['defaultModelSelection']);
  const text = asRecord(s['textGenerationModelSelection']);
  const configured = asRecord(s['providerInstances']);
  const live = instancesOf(listing).filter((i) => i.id);
  const wanted = instance || str(def['instanceId']) || live.find((i) => i.models.length)?.id || '';
  if (!wanted) return undefined;
  const driver = live.find((i) => i.id === wanted)?.driver || str(asRecord(configured[wanted])['driver']) || wanted;
  const order = currentOf(man, driver);
  const given = live.find((i) => i.id === wanted)?.models ?? [];
  // T3 not answering: the manifest's current models and their profiles stand in
  const models = (given.length ? given : order.map((id) => ({ id, options: [] as OptionFacts[] }))).map((m) => {
    const profile = profileOf(man, driver, m.id);
    return { id: m.id, options: m.options.length ? m.options : profile.options, hidden: profile.hidden };
  });
  return {
    instance: wanted,
    driver,
    models,
    order,
    ...(str(text['instanceId']) === wanted && str(text['model']) ? { textGeneration: str(text['model']) } : {}),
    ...(str(def['model']) ? { defaultModel: str(def['model']) } : {}),
    enabled: owner.enabled,
    ...(owner.pins[wanted] ? { pins: owner.pins[wanted] } : {}),
  };
}

// --- one answer for everyone, refreshed when T3's settings or manifest change ---------------------------------------

export const MAX_AGE_MS = 10 * 60_000; // a live listing is asked again after this, whatever changed

interface Kept {
  key: string;
  at: number;
  value: Resolved | undefined;
}

const kept = new Map<string, Kept>();
const keptAll = new Map<string, { key: string; at: number; value: Resolved[] }>();

// Tests put it back between files.
export function resetTiers(): void {
  kept.clear();
  keptAll.clear();
}

const stamp = (path: string): number => {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
};

// What the answer depends on: T3's settings and manifest files, and the owner's settings.
export function tiersKey(userdata: string, owner: ModelSettings): string {
  return [
    stamp(join(userdata, 'settings.json')),
    stamp(join(userdata, 'model-manifest.json')),
    JSON.stringify(owner),
  ].join(':');
}

// The tiers of the instance a chat starts on (undefined when T3 reports no model there), cached by `tiersKey`.
export function tiers(
  c: Pick<cli.Reach, 'home' | 'workspace' | 'mcp' | 'exec'> & { userdata: string; modelSettings?: () => ModelSettings },
  now = Date.now(),
): Effect.Effect<Resolved | undefined> {
  const owner = c.modelSettings?.() ?? DEFAULT_SETTINGS;
  const key = tiersKey(c.userdata, owner);
  const have = kept.get(c.userdata);
  if (have?.key === key && now - have.at < MAX_AGE_MS) return Effect.succeed(have.value);
  return Effect.gen(function* tiers() {
    // T3 not answering: the manifest alone
    const listing = yield* cli
      .withTools(c, 'models', 'models', (t3) => t3.call('orchestrator_capabilities', {}))
      .pipe(Effect.orElseSucceed(() => undefined));
    const facts = factsOf(c.userdata, listing, owner);
    const value = facts && chooseTiers(facts);
    kept.set(c.userdata, { key, at: now, value });
    return value;
  });
}

// Every provider instance T3 lists with models, each with its tiers: Token efficiency mode counts as on (a tier is
// what the work needs, whatever the owner's switch), the owner's pins still hold. For work that runs on each provider
// (the usage window pings). T3 not answering: none.
export function providerTiers(
  c: Pick<cli.Reach, 'home' | 'workspace' | 'mcp' | 'exec'> & { userdata: string; modelSettings?: () => ModelSettings },
  now = Date.now(),
): Effect.Effect<Resolved[]> {
  const owner = { ...(c.modelSettings?.() ?? DEFAULT_SETTINGS), enabled: true };
  const key = `all:${tiersKey(c.userdata, owner)}`;
  const have = keptAll.get(c.userdata);
  if (have?.key === key && now - have.at < MAX_AGE_MS) return Effect.succeed(have.value);
  return Effect.gen(function* providerTiers() {
    const listing = yield* cli
      .withTools(c, 'models', 'models', (t3) => t3.call('orchestrator_capabilities', {}))
      .pipe(Effect.orElseSucceed(() => undefined));
    const value = instancesOf(listing)
      .filter((i) => i.id && i.models.length)
      .flatMap((i) => {
        const facts = factsOf(c.userdata, listing, owner, i.id);
        return (facts && chooseTiers(facts)) ?? [];
      });
    keptAll.set(c.userdata, { key, at: now, value });
    return value;
  });
}
