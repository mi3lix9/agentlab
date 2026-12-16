// What can be hidden on the page, and whether an item is shown. A key is the id of what it is about ('agent:<id>',
// 'companion:<id>') or the name of a part of the page ('overview.needs', 'companion.ask'), never a name that can change.
import { agentIds, companions, displayName, type ClusterJson } from '@agentlab/platform/cluster';

export const MODES = ['show', 'present', 'hide'] as const;
export type Mode = (typeof MODES)[number];

const INFRA: Mode = 'present';

// (part, label, default) for the companion.<part> keys that are parts of every companion's page
export const COMPANION_PARTS: readonly (readonly [string, string, Mode])[] = [
  ['approvals', 'Approvals waiting on you', 'show'],
  ['ask', 'Ask box (post or poll in a channel)', 'show'],
  ['polls', 'Polls and who voted', 'show'],
  ['pulls', 'Pull requests and reviews', 'show'],
  ['delivered', 'Who received what', 'show'],
  ['settings', 'Companion settings', INFRA],
];

export interface Item {
  group: string;
  key: string;
  label: string;
  default: Mode;
}

// What the person chose: whether the hub is presenting, and the mode of each item they changed.
export interface Display {
  presenting: boolean;
  items: Record<string, string>;
}

export const agentKey = (id: string): string => `agent:${id}`;
export const companionKey = (id: string): string => `companion:${id}`;

function item(group: string, key: string, label: string, mode: Mode): Item {
  return { group, key, label, default: mode };
}

// Everything that can be hidden, in the order the Display screen lists it.
export function items(c: ClusterJson): Item[] {
  const out = [
    item('Overview', 'overview.tiles', 'Key numbers', 'show'),
    item('Overview', 'overview.needs', 'Needs you', 'show'),
    item('Overview', 'overview.now', 'What the agents are doing now (chat titles)', 'show'),
    item('Overview', 'overview.activity', 'Recent activity', 'show'),
    item('Overview', 'overview.stacks', 'Stacks', INFRA),
    item('Agents', 'page.agents', 'All agents page', 'show'),
    ...agentIds(c).map((p) => item('Agents', agentKey(p), `${p} agent`, 'show')),
    item('Agents', 'agent.resources', 'Memory and heavy jobs', INFRA),
    item('Agents', 'agent.containers', 'Containers on agent pages', INFRA),
    item('Agents', 'agent.pairing', 'Pair a device', INFRA),
    item('Agents', 'agent.env', 'Environment variables', INFRA),
  ];
  for (const [name, agent] of companions(c)) {
    out.push(item('Companions', companionKey(name), `${displayName(c, name)} (${agent})`, 'show'));
  }
  out.push(...COMPANION_PARTS.map(([part, label, mode]) => item('Companions', `companion.${part}`, label, mode)));
  out.push(item('Companions', 'page.channels', 'Channels page', INFRA));
  const system: [string, string][] = [
    ['jobs', 'Jobs'],
    ['manage', 'Manage agents'],
    ['services', 'Services'],
    ['config', 'Configs'],
    ['storage', 'Storage'],
    ['cleanup', 'Cleanup'],
    ['secrets', 'Secrets'],
    ['notifications', 'Notifications'],
    ['t3desktop', 'Use in T3 desktop'],
  ];
  out.push(...system.map(([k, label]) => item('System', `page.${k}`, label, INFRA)));
  return out;
}

export function modeOf(c: ClusterJson, key: string, s: Display): string {
  return s.items[key] ?? items(c).find((i) => i.key === key)?.default ?? 'show';
}

export function visible(c: ClusterJson, key: string, s: Display): boolean {
  if (key === 'display') return true; // always reachable by its address
  const m = modeOf(c, key, s);
  return m === 'show' || (m === 'present' && !s.presenting);
}
