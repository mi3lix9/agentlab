// Changed secrets applied where they are used, per secrets-map.json's copy / restart / redeploy rules; [hub]
// extra_secrets (a folder and map outside agentlab) get the narrow restart and copy rules only. The rules, read pure.
import { readText } from '@agentlab/platform/files';
import type { Containers } from '@agentlab/core/host';
import type { ClusterJson } from '@agentlab/platform/cluster';
import { z } from 'zod';

export type Change = 'added' | 'changed';
export type Rule = Record<string, unknown>; // one {kind: target}, e.g. {"restart": "core"}
export type Result = [ok: boolean, message: string];

const MapEntry = z.looseObject({
  apply: z.array(z.record(z.string(), z.unknown())).optional(),
  group: z.string().optional(), // what it connects a companion to; without one it is no secret the owner sets
});
type MapEntry = z.infer<typeof MapEntry>;
export type SecretsMap = Record<string, MapEntry>; // its "_about" string is never a secret file's name

const COMPANION_KEY = 'companions/{companion}/';

// secrets-map.json, its entries only; throws when it is unreadable.
export function readMap(path: string): SecretsMap {
  const text = readText(path);
  if (text === undefined) throw new Error(`cannot read ${path}`);
  const raw = JSON.parse(text) as Record<string, unknown>;
  const out: SecretsMap = {};
  for (const [k, v] of Object.entries(raw)) {
    const entry = MapEntry.safeParse(v);
    if (entry.success) out[k] = entry.data;
  }
  return out;
}

// The secret files the owner of a companion sets, in the map's order.
export function companionKeys(map: SecretsMap): string[] {
  return Object.entries(map)
    .filter(([k, e]) => k.startsWith(COMPANION_KEY) && e.group)
    .map(([k]) => k.slice(COMPANION_KEY.length));
}

// ([name, added | changed], removed); the first look only records.
export function changes(
  known: Record<string, string>,
  current: Record<string, string>,
): [[string, Change][], string[]] {
  if (!Object.keys(known).length) return [[], []];
  const changed: [string, Change][] = Object.entries(current)
    .filter(([n, h]) => known[n] !== h)
    .map(([n]) => [n, n in known ? 'changed' : 'added']);
  return [
    changed,
    Object.keys(known)
      .filter((n) => !(n in current))
      .sort(),
  ];
}

// (rule entry, {placeholder: value}) for a secret file, or (undefined, {}).
export function match(rules: SecretsMap, name: string): [MapEntry | undefined, Record<string, string>] {
  const exact = rules[name];
  if (exact) return [exact, {}];
  for (const [key, entry] of Object.entries(rules)) {
    if (!key.includes('{')) continue;
    const pattern = `^${key.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{(\w+)\}/g, '(?<$1>[a-z0-9-]+)')}$`;
    const m = new RegExp(pattern).exec(name);
    if (m) return [entry, { ...m.groups }];
  }
  return [undefined, {}];
}

// Adds {agent_home} for a companion's secret: the home of the agent it belongs to.
export function withAgent(
  names: Record<string, string>,
  cfg: Pick<ClusterJson, 'agents' | 'companions'>,
): Record<string, string> {
  const companion = names['companion'];
  if (companion === undefined) return names;
  const agent = cfg.companions.find((c) => c.name === companion)?.agent;
  const path = cfg.agents.find((a) => a.id === agent)?.path;
  return path ? { ...names, agent_home: `${path}/home` } : names;
}

export function fill(value: string, names: Record<string, string>): string {
  let out = value;
  for (const [k, v] of Object.entries(names)) out = out.replaceAll(`{${k}}`, v);
  return out;
}

export const homesOf = (cfg: Pick<ClusterJson, 'agents'>): string[] =>
  cfg.agents.filter((a) => a.path).map((a) => `${a.path.replace(/\/+$/, '')}/home`);

export const done = (ok: boolean, message: string): Result => [ok, message];

// The rule kinds a secret's map may name, in the order they are looked for.
export const RULE_KINDS = ['copy', 'restart', 'redeploy'] as const;
export type RuleKind = (typeof RULE_KINDS)[number];

// The names of the containers of one stack.
export const stackContainers = (items: Containers['items'], stack: string): string[] =>
  items.filter((c) => c.stack === stack).map((c) => c.name);

// The names of the containers an extra secret may restart: by name prefix, never the hub's own stack or Coolify's.
export const restartableContainers = (items: Containers['items'], prefix: string): string[] =>
  items.filter((c) => c.name.startsWith(prefix) && !['', 'coolify'].includes(c.stack)).map((c) => c.name);

export function detailOf(results: Result[]): string {
  return results.map(([good, msg]) => (good ? '✓ ' : '✗ ') + msg).join(' · ');
}

export interface SecretsState {
  secrets?: Record<string, string>; // file -> sha256
  extra_secrets?: Record<string, string>;
}
