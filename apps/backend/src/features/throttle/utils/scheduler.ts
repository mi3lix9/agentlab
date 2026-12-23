// Which queued heavy jobs may start now; with nothing running, the next job always starts.
import type { HoldReason } from '@agentlab/platform/requests/spool';
import { ADMIT_GAP_MS, AGENT_HEADROOM_MB, LIGHT_MB, MEMORY_PRESSURE_MAX, POOL_HEADROOM_MB } from './settings.ts';

export interface ThrottleJob {
  agent: string;
  id: string;
  signature: string;
  tool: string;
  label: string;
  created: number; // epoch ms
  seen: number; // epoch ms
  admitted: boolean;
  rssMb: number;
  estimateMb: number;
  known: boolean; // a measured peak exists for this signature, or its tool never reports one
  heldBy?: HoldReason; // set by toAdmit on a job it leaves waiting
}

export type MemoryUse = [used: number, limit: number]; // MB

function stillToUse(jobs: Iterable<ThrottleJob>): number {
  let sum = 0;
  for (const j of jobs) sum += Math.max(0, j.estimateMb - j.rssMb);
  return sum;
}

function freeRoom(
  running: ThrottleJob[],
  pool: MemoryUse,
  agents: ReadonlyMap<string, MemoryUse | undefined>,
): Map<string, number> {
  const free = new Map<string, number>([['pool', pool[1] - POOL_HEADROOM_MB - pool[0] - stillToUse(running)]]);
  for (const [agent, usage] of agents) {
    if (usage)
      free.set(agent, usage[1] - AGENT_HEADROOM_MB - usage[0] - stillToUse(running.filter((j) => j.agent === agent)));
  }
  return free;
}

// The least-loaded agent's oldest job first, round by round.
function fairOrder(queued: ThrottleJob[], running: ThrottleJob[]): ThrottleJob[] {
  const load = new Map<string, number>();
  for (const j of running) load.set(j.agent, (load.get(j.agent) ?? 0) + 1);
  const waiting = [...queued].sort((a, b) => a.created - b.created);
  const order: ThrottleJob[] = [];
  while (waiting.length) {
    let best = 0;
    for (let i = 1; i < waiting.length; i++) {
      const [a, b] = [waiting[i], waiting[best]];
      if (!a || !b) continue;
      const [la, lb] = [load.get(a.agent) ?? 0, load.get(b.agent) ?? 0];
      if (la < lb || (la === lb && a.created < b.created)) best = i;
    }
    const [next] = waiting.splice(best, 1);
    if (!next) break;
    order.push(next);
    load.set(next.agent, (load.get(next.agent) ?? 0) + 1);
  }
  return order;
}

// A job known to need little memory: it starts without waiting out ADMIT_GAP_MS.
export const isLight = (job: ThrottleJob): boolean => job.known && job.estimateMb <= LIGHT_MB;

// pool: [used, limit] MB; agents: {agent: [used, limit], or undefined while it isn't running}; the jobs to start now.
export function toAdmit(
  jobs: ThrottleJob[],
  pool: MemoryUse,
  agents: ReadonlyMap<string, MemoryUse | undefined>,
  memoryPressure: number,
  ioPressure: number,
  ioPressureMax: number,
  sinceLastStartMs: number,
): ThrottleJob[] {
  const running = jobs.filter((j) => j.admitted);
  const queued = jobs.filter((j) => !j.admitted);
  if (running.length && ioPressure > ioPressureMax) {
    for (const job of queued) job.heldBy = 'disk pressure';
    return [];
  }
  const tooSoon = running.length > 0 && sinceLastStartMs < ADMIT_GAP_MS;
  const free = freeRoom(running, pool, agents);
  const measuring = new Set(running.filter((j) => !j.known).map((j) => j.signature));
  const heldAgents = new Set<string>();
  const admitted: ThrottleJob[] = [];
  let blocked: HoldReason | undefined; // holds the whole queue from here on
  for (const job of fairOrder(queued, running)) {
    if (blocked) {
      job.heldBy = blocked;
      continue;
    }
    if (heldAgents.has(job.agent)) {
      job.heldBy = 'agent memory';
      continue;
    }
    if (tooSoon && !isLight(job)) {
      job.heldBy = 'the gap between starts';
      continue;
    }
    if (!job.known && measuring.has(job.signature)) {
      job.heldBy = 'a first run of the same command';
      continue;
    }
    const idle = !running.length && !admitted.length;
    if (admitted.length)
      blocked = 'its turn'; // one start at a time; the next waits out ADMIT_GAP_MS
    else if (!idle && memoryPressure > MEMORY_PRESSURE_MAX) blocked = 'memory pressure';
    else if (!idle && job.estimateMb > (free.get('pool') ?? 0)) blocked = 'pool memory';
    if (blocked) {
      job.heldBy = blocked;
      continue;
    }
    if (!idle && job.estimateMb > (free.get(job.agent) ?? 0)) {
      heldAgents.add(job.agent);
      job.heldBy = 'agent memory';
      continue;
    }
    admitted.push(job);
    free.set('pool', (free.get('pool') ?? 0) - job.estimateMb);
    free.set(job.agent, (free.get(job.agent) ?? 0) - job.estimateMb);
    if (!job.known) measuring.add(job.signature);
  }
  return admitted;
}
