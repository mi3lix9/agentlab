// Gateway rules (Zero Trust → Traffic policies) that fit agentlab into an account that already has its own setup.
// One promise, whatever the account's own rules say: agentlab's people reach agentlab's names, an Allow ahead of every
// other rule (Gateway stops at the first match). agentlab never changes the account's rules, it only moves them down
// when there's no room ahead of them. This module plans the rules; cloudflare.ts reads and writes them.
import { emailKey } from '@agentlab/core/person-rules';
import { sha256Hex } from '@agentlab/platform/utils/hash';
import { pyDumps } from '@agentlab/platform/utils/json';
import { privateNetwork, type Cluster } from '@/core/config.ts';
import { render } from '@/features/stacks/index.ts';
import type { Json } from '@/core/util.ts';
import { warpOn } from './names.ts';

export interface Wanted {
  suffix: string;
  filters: string[];
  action: string;
  traffic: string;
  identity: string;
}

export interface RuleSpec {
  filters: string[];
  action: string;
  traffic: string;
  identity: string;
}

export interface Rule extends RuleSpec {
  name: string;
  description: string;
  enabled: boolean;
  precedence: number;
}

export interface Seen {
  rules: number; // the account's own rules
}

function set(values: string[]): string {
  return `{${values.map((v) => JSON.stringify(v)).join(' ')}}`;
}

function who(emails: Set<string>, domains: Set<string>): string {
  const parts = emails.size ? [`identity.email in ${set([...emails].sort())}`] : [];
  for (const d of [...domains].sort()) {
    parts.push(`identity.email matches ${JSON.stringify(`.*@${d.replaceAll('.', '[.]')}$`)}`);
  }
  return parts.join(' or ');
}

// The rules in the order they run. Gateway's network rules see the address a private hostname resolves to inside the
// tunnel (the edge's).
export function wanted(cfg: Cluster): Wanted[] {
  const emails = new Set(render.people(cfg).map(emailKey));
  const domains = new Set(cfg.auth.allow_domains.map((d) => d.toLowerCase()));
  if (!privateNetwork(cfg)) return [];
  let edge = `net.dst.ip == ${render.EDGE_IP} and net.dst.port in {80 443}`;
  // the T3 desktop's hub address, plain http on port 80 alone
  if (warpOn(cfg)) edge = `(${edge}) or (net.dst.ip == ${render.HUB_WARP_IP} and net.dst.port == 80)`;
  return [{ suffix: 'allow', filters: ['l4'], action: 'allow', traffic: edge, identity: who(emails, domains) }];
}

// The rule spec's hash, stamped into its description: a rule whose stamp differs is updated. The spec is written as
// Python's json.dumps(sort_keys=True), so the stamps made before stay the same.
export function stamp(spec: RuleSpec): string {
  return sha256Hex(pyDumps(spec, { sortKeys: true }), 12);
}

// What a rule PUT carries; everything else Cloudflare returns is its own bookkeeping.
export const RULE_FIELDS = [
  'name',
  'description',
  'action',
  'enabled',
  'filters',
  'traffic',
  'identity',
  'device_posture',
  'rule_settings',
  'schedule',
  'expiration',
  'precedence',
];

function precedenceOf(r: Json): number {
  return r['precedence'] as number;
}

function isNetwork(r: Json | undefined): boolean {
  return Array.isArray(r?.['filters']) && (r['filters'] as unknown[]).includes('l4');
}

// [n precedences for agentlab's network rules, [rule, new precedence] for the account's network rules to move].
// Network and HTTP rules run in separate orders, so only the account's network rules matter for where agentlab's go:
// the n highest free numbers below its first one. Numbers are unique across all rules, so HTTP and DNS rules' numbers
// are only avoided. With no room there, agentlab's take the lowest free numbers and the account's network rules in the
// way move up past them, keeping their order (moves run last first, so none ever collide).
export function places(theirs: Json[], n: number): [number[], [Json, number][]] {
  if (!n) return [[], []];
  const held = new Map<number, Json>();
  for (const r of theirs) if (Number.isInteger(r['precedence'])) held.set(precedenceOf(r), r);
  const network = [...held.values()].filter((r) => isNetwork(r)).sort((a, b) => precedenceOf(a) - precedenceOf(b));
  const first = network[0] ? precedenceOf(network[0]) : Math.max(0, ...held.keys()) + 1000;
  const below: number[] = [];
  for (let p = first - 1; p >= 0 && below.length < n; p--) if (!held.has(p)) below.push(p);
  if (below.length === n) return [below.sort((a, b) => a - b), []];
  const slots: number[] = [];
  for (let p = 0; slots.length < n; p++) if (!held.has(p)) slots.push(p);
  const moves: [Json, number][] = [];
  let floor = (slots.at(-1) ?? 0) + 1;
  for (const r of network) {
    if (precedenceOf(r) >= floor) break;
    let to = floor;
    while (held.has(to) && held.get(to) !== r && !isNetwork(held.get(to))) to++;
    moves.push([r, to]);
    floor = to + 1;
  }
  return [slots, moves.toReversed()];
}

export function specOf(body: Rule): RuleSpec {
  return { filters: body.filters, action: body.action, traffic: body.traffic, identity: body.identity };
}
