// What `agentctl agent add | set | remove` work out before they change anything: the limits asked for, the host ports a
// new agent gets, and how an edit of cluster.toml fails.
import { Effect } from 'effect';
import type { Cluster } from '@/core/config.ts';
import { Failed, Needs } from '@/core/util.ts';

export interface AgentRow {
  id: string;
  owner: string;
  memory: string;
  cpus: number;
  path: string;
}

export function rowOf(a: AgentRow): AgentRow {
  return { id: a.id, owner: a.owner, memory: a.memory, cpus: a.cpus, path: a.path };
}

export function rowLine(r: AgentRow): string {
  return `  ${r.id.padEnd(16)} ${r.owner.padEnd(32)} ${r.memory.padStart(5)} RAM  ${r.cpus} CPU  ${r.path}`;
}

// {key: value} for the agent block: memory as given ('12g'), cpus as a number; 'default' means null (drop it).
export function limits(
  memory: string | null = null,
  cpus: string | null = null,
): Record<string, string | number | null> {
  const out: Record<string, string | number | null> = {};
  if (memory !== null) out['memory'] = memory === 'default' ? null : memory.toLowerCase();
  if (cpus !== null) {
    if (cpus === 'default') out['cpus'] = null;
    else {
      const n = Number(cpus);
      if (!Number.isFinite(n) || (!cpus.includes('.') && !Number.isInteger(n)) || cpus.trim() === '') {
        throw new Failed(`invalid literal for cpus: '${cpus}'`);
      }
      out['cpus'] = n;
    }
  }
  return out;
}

// When agents are published on host ports, the next free block laid out like the last agent's (7101-7105, 7111-7115
// -> 7121-7125); {} when none are.
export function nextPorts(cfg: Cluster): Record<string, number> {
  const shown = cfg.agents.map((a) => a.publish).filter((p) => Object.keys(p).length);
  const last = shown.at(-1);
  if (!last) return {};
  const agents = new Set(shown.flatMap((p) => Object.values(p)));
  const used = new Set([...agents, ...(cfg.hub.publish ? [cfg.hub.publish] : [])]);
  const low = Math.min(...Object.values(last));
  const offsets = Object.entries(last)
    .sort(([, a], [, b]) => a - b)
    .map(([tool, port]): [string, number] => [tool, port - low]);
  let base = (Math.floor(Math.max(...agents) / 10) + 1) * 10 + (low % 10);
  while (offsets.some(([, o]) => used.has(base + o) || base + o > 65535)) base += 10;
  if (base + Math.max(...offsets.map(([, o]) => o)) > 65535) {
    throw new Needs('no free host ports left to publish a new agent on: set [agents.publish] by hand');
  }
  return Object.fromEntries(offsets.map(([tool, o]) => [tool, base + o]));
}

// The words that say what becomes of the agent's per-person disk, which `agent remove` keeps.
export function keptDisk(
  name: string,
  img: string,
  others: string[],
  real: string,
  owner: string,
  remove: string,
): string {
  if (others.length) return `keep the ${name} disk ${img}: used by their other agents (${others.join(', ')})`;
  return `keep the ${name} disk ${img}${real}: ${owner} has no other agent; remove it with \`${remove}\``;
}

// An edit of cluster.toml that fails: what it says is the Failed (an error of its own is said as Failed).
export const edited = <A>(edit: () => A): Effect.Effect<A, Failed> =>
  Effect.try({ try: edit, catch: (error) => (error instanceof Failed ? error : new Failed((error as Error).message)) });
