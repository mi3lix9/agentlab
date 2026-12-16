// Which model a new chat runs on, as `t3 thread start` flags: T3's default model, or a tier (tiers.ts) at a relative
// effort. A chat can switch models only within its provider, so everything resolves on the default's provider instance.
import { levelOf, type Chosen, type Effort, type Resolved, type Tier } from '@agentlab/core/models';
import { isRecord } from '@agentlab/platform/utils/json';
import { settings, type Json } from './runtime.ts';

export type Model =
  { kind: 'default'; effort?: Effort | undefined } | { kind: 'tier'; tier: Tier; effort?: Effort | undefined };

export function defaultSelection(userdata: string): Json | undefined {
  const s = settings(userdata)['defaultModelSelection'];
  return isRecord(s) ? s : undefined;
}

export function chosenFor(resolved: Resolved | undefined, model: Model): Chosen | undefined {
  if (!resolved) return undefined;
  return (model.kind === 'default' ? resolved.default : resolved.tiers[model.tier]) ?? undefined;
}

// `t3 thread start` flags for a model: a tier always names its model; the default one only when an effort is asked for
// (else T3's own defaults); none when T3 reports no model.
export function modelArgs(resolved: Resolved | undefined, model: Model): string[] {
  const picked = chosenFor(resolved, model);
  if (!resolved || !picked) return [];
  const level = levelOf(picked, model.effort);
  if (model.kind === 'default' && !level) return [];
  return [
    '--provider',
    resolved.instance,
    '--model',
    picked.model,
    ...(level && picked.effort ? ['--option', `${picked.effort.option}=${level}`] : []),
  ];
}

// The model id a chat on this model runs ('' when T3 reports none).
export function modelId(resolved: Resolved | undefined, model: Model): string {
  return chosenFor(resolved, model)?.model ?? '';
}

// T3's built-in provider instances, each named after its driver; settings.json's providerInstances adds or turns off.
const BUILT_IN_INSTANCES = ['claudeAgent', 'codex'];
const CLAUDE = 'claudeAgent';

// A driver's models in the manifest, best first: its chat default, then its current models in the manifest's order.
function modelsOf(m: Json, driver: string): string[] {
  const providers = isRecord(m['providers']) ? m['providers'] : {};
  const current = isRecord(m['currentModels']) ? m['currentModels'] : {};
  const p = isRecord(providers[driver]) ? providers[driver] : {};
  const defaults = isRecord(p['defaults']) ? p['defaults'] : {};
  const listed = Array.isArray(current[driver]) ? (current[driver] as unknown[]) : [];
  const known = Array.isArray(p['models']) ? (p['models'] as unknown[]) : [];
  const live = known.filter((x) => isRecord(x) && x['status'] === 'current').map((x) => (x as Json)['slug']);
  const all = [defaults['chat'], ...listed, ...live].filter((s): s is string => typeof s === 'string' && s !== '');
  return [...new Set(all)];
}

// The [provider instance, model] a chat started outside a T3 project's own default runs on (a project added for it
// has no default of its own, and T3 then refuses the chat): T3's default model when that provider is on, else the
// best Claude model of an enabled Claude instance, else any enabled provider's chat model; null when there is none.
export function chatModel(settings: Json, manifest: Json): [string, string] | null {
  const raw = isRecord(settings['providerInstances']) ? settings['providerInstances'] : {};
  const instances = new Map<string, string>(); // enabled instance -> driver
  for (const id of BUILT_IN_INSTANCES) instances.set(id, id);
  for (const [id, v] of Object.entries(raw)) {
    if (!isRecord(v)) continue;
    if (v['enabled'] === false) instances.delete(id);
    else instances.set(id, typeof v['driver'] === 'string' && v['driver'] ? v['driver'] : id);
  }
  const m = isRecord(manifest['manifest']) ? manifest['manifest'] : {};
  const def = isRecord(settings['defaultModelSelection']) ? settings['defaultModelSelection'] : {};
  const [defInstance, defModel] = [def['instanceId'], def['model']];
  if (typeof defInstance === 'string' && instances.has(defInstance) && typeof defModel === 'string' && defModel) {
    return [defInstance, defModel];
  }
  const enabled = [...instances].sort(
    ([a, da], [b, db]) => Number(db === CLAUDE) - Number(da === CLAUDE) || a.localeCompare(b),
  );
  for (const [id, driver] of enabled) {
    const best = modelsOf(m, driver)[0];
    if (best) return [id, best];
  }
  return null;
}
