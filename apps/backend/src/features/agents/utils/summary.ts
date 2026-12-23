// What the hub shows on this agent's card. Anyone who sees the agent sees it: sign-ins, connectors, memory and the
// throttle's heavy jobs, never what it works on.
import { dirname, join, normalize } from 'node:path';
import type { Summary } from '@agentlab/core/accounts';
import type { Ctx } from '@/core/agent-ctx.ts';
import { readJsonLoose, readText } from '@agentlab/platform/files';
import { asScalarString as str, isRecord } from '@agentlab/platform/utils/json';
import { browserUp } from '@/core/browser.ts';
import { pathExists } from '@/core/files.ts';

const MB = 2 ** 20;
export const CGROUP = '/sys/fs/cgroup';

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.map(str) : [];
}

// The heavy jobs the host throttle runs and holds back for this agent (it writes them here).
export function heavyJobs(ctx: Ctx): { running: string[]; waiting: string[] } {
  const status = readJsonLoose(ctx.paths.throttleStatus);
  if (!isRecord(status)) return { running: [], waiting: [] };
  return { running: strings(status['running']), waiting: strings(status['waiting']) };
}

// Our cgroup's folder: the container's root (its own cgroup namespace), or the host agent's systemd unit.
export function ownCgroup(cgroup = CGROUP, procCgroup = '/proc/self/cgroup'): string {
  const line = (readText(procCgroup) ?? '').split('\n').find((l) => l.startsWith('0::'));
  if (line === undefined) return cgroup;
  let here = normalize(join(cgroup, line.slice(3).trim().replace(/^\/+/, '')));
  while (here !== cgroup && here.startsWith(cgroup) && !pathExists(join(here, 'memory.current'))) here = dirname(here);
  return here.startsWith(cgroup) ? here : cgroup;
}

// The machine's memory in MB, or null.
export function totalMb(meminfo = '/proc/meminfo'): number | null {
  const line = (readText(meminfo) ?? '').split('\n').find((l) => l.startsWith('MemTotal:'));
  const kb = Number(line?.split(/\s+/)[1]);
  return line && Number.isFinite(kb) ? Math.floor(kb / 1024) : null;
}

// Used MB without file cache, and the limit in MB; no limit (the host agent) is the machine's memory.
export function memory(
  cgroup = CGROUP,
  procCgroup = '/proc/self/cgroup',
  total: () => number | null = totalMb,
): { used: number | null; limit: number | null } {
  const folder = ownCgroup(cgroup, procCgroup);
  const read = (name: string) => readText(join(folder, name));
  const stat = read('memory.stat');
  const current = read('memory.current');
  const max = read('memory.max');
  if (stat === undefined || current === undefined || max === undefined) return { used: null, limit: null };
  const fields = new Map<string, number>();
  for (const line of stat.split('\n')) {
    const [k, v] = line.split(' ');
    if (k && v) fields.set(k, Number(v));
  }
  const used = Number(current) - (fields.get('active_file') ?? 0) - (fields.get('inactive_file') ?? 0);
  if (!Number.isFinite(used)) return { used: null, limit: null };
  const limit = /^\d+$/.test(max.trim()) ? Math.floor(Number(max.trim()) / MB) : total();
  return { used: Math.floor(used / MB), limit };
}

export function resources(
  ctx: Ctx,
  cgroup = CGROUP,
  procCgroup = '/proc/self/cgroup',
  total: () => number | null = totalMb,
): Summary['resources'] {
  const { used, limit } = memory(cgroup, procCgroup, total);
  return { usedMB: used, limitMB: limit, ...heavyJobs(ctx), paused: 0 };
}

// {installed, running, since} while a newer T3 waits for a restart (agent-updater writes it), else null.
export function t3Update(ctx: Ctx): Summary['t3Update'] {
  const w = readJsonLoose(ctx.paths.t3Update);
  if (!isRecord(w) || w['installed'] === undefined || w['running'] === undefined) return null;
  const since = Number(w['since']);
  return Number.isFinite(since) ? { installed: str(w['installed']), running: str(w['running']), since } : null;
}

// What the image's agent-t3-connect last saw (T3 Connect on, allowed by the cluster, devices revoked), else null.
export function t3Connect(ctx: Ctx): Summary['t3Connect'] {
  const s = readJsonLoose(ctx.paths.t3Connect);
  if (!isRecord(s) || typeof s['on'] !== 'boolean') return null;
  const revoked = Number(s['revoked']);
  return {
    on: s['on'],
    allowed: s['allowed'] === true,
    revoked: Number.isInteger(revoked) && revoked > 0 ? revoked : 0,
  };
}

// The CLI releases the tools updater rolled back and holds (agent-tools' tools.json), newest first.
export function toolsHeld(ctx: Ctx): Summary['toolsHeld'] {
  const state = readJsonLoose(ctx.paths.tools);
  const held = isRecord(state) && isRecord(state['held']) ? state['held'] : {};
  const out: Summary['toolsHeld'] = [];
  for (const [key, h] of Object.entries(held)) {
    if (!isRecord(h)) continue;
    const at = Number(h['at']);
    out.push({
      label: str(h['label']) || key,
      version: str(h['version']),
      previous: str(h['previous'] ?? ''),
      check: str(h['check']),
      at: Number.isFinite(at) ? at : 0,
    });
  }
  return out.sort((a, b) => b.at - a.at);
}

// The card's parts that the agent's other features know (sign-ins, connectors, onboarding, the code index); the
// Accounts entry gives them, so the hub, which reads this feature too, reaches none of the code that talks to T3.
export type CardParts = Pick<Summary, 'accounts' | 'connectors' | 'onboarded' | 'codeIndex'>;

export async function summary(ctx: Ctx, parts: CardParts): Promise<Summary> {
  return {
    agent: ctx.env.agentId,
    owner: ctx.env.owner,
    ...parts,
    resources: resources(ctx),
    browserUp: await browserUp(),
    t3Update: t3Update(ctx),
    t3Connect: t3Connect(ctx),
    toolsHeld: toolsHeld(ctx),
  };
}

// Whether two cards say the same but for the memory in use, which moves all the time.
export const sameCard = (a: Summary | null, b: Summary | null): boolean => {
  const still = (s: Summary | null) => s && { ...s, resources: { ...s.resources, usedMB: 0 } };
  return Bun.deepEquals(still(a), still(b));
};
