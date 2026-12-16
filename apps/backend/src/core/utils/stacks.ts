// Stacks grouped by agent: its own stack (agentlab-agent-<id>) plus its companions' (agentlab-companion-<name>).
import {
  AGENT_STACK,
  agentIds,
  agents,
  COMPANION_STACK,
  companions,
  displayName,
  type ClusterJson,
} from '@agentlab/platform/cluster';
import type { Container } from '@agentlab/core/host';
import { DAY_MS, HOUR_MS, MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';

export { AGENT_STACK, COMPANION_STACK };
export const STACK_LABELS: Readonly<Record<string, string>> = {
  'agentlab-core': 'Core · edge, gate, hub',
  coolify: 'Coolify',
  other: 'Other containers',
};
const LABEL_ORDER = Object.keys(STACK_LABELS);

// (agent id, role): role is 'agent' for the agent's own stack, else the companion's name; [null, null] outside.
export function domainOf(c: ClusterJson, id = ''): [string | null, string | null] {
  if (id.startsWith(AGENT_STACK) && agents(c).has(id.slice(AGENT_STACK.length))) {
    return [id.slice(AGENT_STACK.length), 'agent'];
  }
  if (id.startsWith(COMPANION_STACK)) {
    const name = id.slice(COMPANION_STACK.length);
    const owner = companions(c).get(name);
    if (owner) return [owner, name];
  }
  return [null, null];
}

// agentlab's own stacks and cluster.json's extra ones; anything else stays off the page.
export function known(c: ClusterJson, sid: string): boolean {
  return Object.hasOwn(STACK_LABELS, sid) || Boolean(domainOf(c, sid)[0]) || c.hub.extra_stacks.includes(sid);
}

export function stackLabel(c: ClusterJson, sid: string): string {
  if (Object.hasOwn(STACK_LABELS, sid)) return STACK_LABELS[sid] ?? sid;
  const [agent, role] = domainOf(c, sid);
  if (agent && role) return role === 'agent' ? `${agent} agent` : `${displayName(c, role)} · ${agent} companion`;
  return sid;
}

export function healthy(r: Container): boolean {
  return r.state === 'running' && !(r.status ?? '').includes('unhealthy');
}

// Containers the page may restart or read logs of: those of known stacks.
export function containerNames(c: ClusterJson, items: Container[]): Set<string> {
  return new Set(items.filter((r) => known(c, r.stack || 'other')).map((r) => r.name));
}

export function byStack(c: ClusterJson, items: Container[]): Map<string, Container[]> {
  const groups = new Map<string, Container[]>();
  for (const r of items) {
    const sid = r.stack || 'other';
    if (known(c, sid)) groups.set(sid, [...(groups.get(sid) ?? []), r]);
  }
  for (const [k, v] of groups)
    groups.set(
      k,
      [...v].sort((a, b) => cmp(a.service, b.service)),
    );
  return groups;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function restOrder(c: ClusterJson, sid: string): [number, number, string] {
  const extra = c.hub.extra_stacks;
  if (Object.hasOwn(STACK_LABELS, sid)) return [0, LABEL_ORDER.indexOf(sid), sid];
  return [1, extra.includes(sid) ? extra.indexOf(sid) : extra.length, sid];
}

// [(agent id or null, [stack ids])]: each shown agent's stacks (its own first), then the rest.
export function byDomain(
  c: ClusterJson,
  shown: (agentId: string) => boolean,
  stackIds: string[],
): [string | null, string[]][] {
  const out: [string | null, string[]][] = [];
  for (const a of agentIds(c)) {
    const mine = stackIds.filter((s) => domainOf(c, s)[0] === a);
    // stable: the agent's own stack first, the rest as given
    mine.sort((x, y) => Number(domainOf(c, x)[1] !== 'agent') - Number(domainOf(c, y)[1] !== 'agent'));
    if (mine.length && shown(a)) out.push([a, mine]);
  }
  const rest = stackIds
    .filter((s) => !domainOf(c, s)[0])
    .sort((x, y) => {
      const [a, b] = [restOrder(c, x), restOrder(c, y)];
      return a[0] - b[0] || a[1] - b[1] || cmp(a[2], b[2]);
    });
  if (rest.length) out.push([null, rest]);
  return out;
}

const UP = /^Up (\d+|an?|about an?|less than an?) (second|minute|hour|day|week)/i;
const UNIT: Record<string, number> = {
  second: SECOND_MS,
  minute: MINUTE_MS,
  hour: HOUR_MS,
  day: DAY_MS,
  week: 7 * DAY_MS,
};
export const AGENT_GRACE_MS = 90 * SECOND_MS; // after an agent's container (re)starts in which not answering yet reads "starting"
export type AgentState = 'online' | 'starting' | 'not answering' | 'offline';

// How long a running container has been up (ms), from Docker's "Up 5 minutes" (undefined when it is not running).
export function uptime(r: Container): number | undefined {
  const up = r.state === 'running' ? UP.exec(String(r.status ?? '')) : null;
  if (!up) return undefined;
  const n = /^\d+$/.test(up[1] ?? '') ? Number(up[1]) : 1;
  return n * (UNIT[(up[2] ?? '').toLowerCase()] ?? 0);
}

// One answer for every screen: online is its container up AND the agent answering; starting while its container
// (re)starts or for AGENT_GRACE_MS after; not answering when it is up but silent past that; offline when nothing runs.
export function agentState(agentId: string, items: Container[], answers: boolean): AgentState {
  if (answers) return 'online';
  const mine = items.filter((r) => r.stack === `${AGENT_STACK}${agentId}`);
  const up = mine
    .filter(healthy)
    .map(uptime)
    .filter((u): u is number => u !== undefined);
  if (
    mine.some((r) => r.state === 'restarting' || r.state === 'created') ||
    (up.length && Math.min(...up) < AGENT_GRACE_MS)
  ) {
    return 'starting';
  }
  return mine.some(healthy) ? 'not answering' : 'offline';
}

export interface ContainerRow {
  name: string;
  service: string;
  state: string;
  status: string;
  image: string;
  healthy: boolean;
}

export function containerRow(r: Container): ContainerRow {
  return {
    name: r.name,
    service: r.service,
    state: r.state ?? '',
    status: r.status || (r.state ?? ''),
    image: r.image ?? '',
    healthy: healthy(r),
  };
}

export interface StackRow {
  id: string;
  label: string;
  profile: string | null;
  role: string | null;
  containers: ContainerRow[];
  state?: AgentState;
}

export function stackRow(c: ClusterJson, sid: string, items: Container[]): StackRow {
  const [agent, role] = domainOf(c, sid);
  return { id: sid, label: stackLabel(c, sid), profile: agent, role, containers: items.map(containerRow) };
}
