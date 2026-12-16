// What several screens read the same way: the viewer's agents and companions, their states, chat links, disks.
import type { Usage } from '@agentlab/core/host';
import { emailKey } from '@agentlab/core/person-rules';
import type { WatchView } from '@agentlab/core/watch';
import { companions, isHostAgent } from '@agentlab/platform/cluster';
import {
  mine,
  mineCompanion,
  shown,
  shownCompanion,
  shownProfiles,
  type View,
  type ViewServices,
} from '@/features/display/index.ts';
import { agentState, type AgentState } from '@/core/utils/stacks.ts';
import type { Asking, DocketNeeds, FailedJobs } from '@/features/inbox/index.ts';
import { peopleDisks, type Disk } from '@/core/utils/disks.ts';
import type { Companion } from '@/features/companions/index.ts';
import type { Snapshot } from '@/core/host-client.ts';
import type { Summary } from '@/features/agents/client.ts';
import { links } from './cluster.ts';

// The viewer's companions (one agent's, or all) as list screens show them: each read once, without its ledger.
export function shownCompanions(v: View, profile?: string): Companion[] {
  return [...companions(v.ctx.cluster)]
    .filter(([n, p]) => (profile === undefined || p === profile) && shownCompanion(v.ctx, n))
    .map(([n]) => v.services.companions.companion(n));
}

// The viewer's own agents' first answers of how busy they are, before a screen reads them.
export function ownT3Ready(v: View): Promise<void> {
  return v.services.t3.ready(shownProfiles(v.ctx).filter((p) => mine(v.ctx, p)));
}

// Chat opens your newest chat (the T3 app's link, which the web app opens in the app or on the web) for your own
// agent, or its T3 on the web signed in before any chat; the web page for an agent you only see.
export function chatLink(v: View, p: string): string {
  const plain = links(v.ctx.cluster, p, v.ctx.host).chat;
  if (!mine(v.ctx, p)) return plain;
  // the host agent's T3 pairs only devices from its own host, so its page opens as it is
  return (
    v.services.t3.newestChatLink(p) ||
    (isHostAgent(v.ctx.cluster, p) ? plain : `/api/agents/${encodeURIComponent(p)}/t3`)
  );
}

// The viewer's own agents' T3 chats asking them something (counts only).
export function askingChats(v: View): Asking {
  const out: Asking = new Map();
  for (const p of shownProfiles(v.ctx)) if (mine(v.ctx, p)) out.set(p, [v.services.t3.live(p).waiting, chatLink(v, p)]);
  return out;
}

// Each agent's one state from its containers and whether it answered (its summary).
export function agentStates(snapshot: Snapshot, sums: Map<string, Summary | null>): Map<string, AgentState> {
  const items = snapshot.containers.items;
  return new Map([...sums].map(([p, s]) => [p, agentState(p, items, s !== null)]));
}

// (disk, label) for Home: the shared pool, or the person's own disk.
export function myDisk(v: View, usage: Usage | null): [Disk | null, string] {
  if (v.ctx.cluster.storage.mode === 'per-person') {
    if (v.ctx.viewer.admin) return [null, ''];
    return [peopleDisks(usage).get(v.ctx.viewer.email) ?? null, 'Your disk'];
  }
  return shown(v.ctx, 'storage.manage') ? [usage?.pool ?? null, 'This machine’s disk'] : [null, ''];
}

export const CONVERT_FIELDS = [
  'state',
  'at',
  'why',
  'data',
  'copied',
  'rate',
  'eta',
  'passes',
  'fresh',
  'busy',
  'agents',
  'running',
];

// The disk conversions under way that the viewer may see (an admin every disk; a person their own), or only the one
// holding `agent`.
export function converts(v: View, usage: Usage | null, agent?: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const list = Object.entries(usage?.converts ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [disk, c] of list) {
    if (agent !== undefined && !c.agents.includes(agent)) continue;
    const viewer = v.ctx.viewer;
    if (agent === undefined && !(viewer.admin || c.owners.some((o) => viewer.admin || emailKey(o) === viewer.email)))
      continue;
    const row: Record<string, unknown> = { disk };
    for (const k of CONVERT_FIELDS) if (Object.hasOwn(c, k)) row[k] = (c as Record<string, unknown>)[k];
    out.push(row);
  }
  return out;
}

// Docket's Needs-you numbers for the viewer (counts only); null when Docket doesn't answer.
export function docketNeeds(v: View): Promise<DocketNeeds | null> {
  return v.docket.needs(v.identity);
}

// The viewer's own agents that run PR watches (the host agent runs none).
const watchingAgents = (v: View) =>
  shownProfiles(v.ctx).filter((p) => mine(v.ctx, p) && !isHostAgent(v.ctx.cluster, p));

// How many asks each own agent's PR watches have waiting: its kept count, for the menu's Needs you number.
export async function ownWatchAsks(v: View): Promise<Map<string, number>> {
  const own = watchingAgents(v);
  const counts = await Promise.all(own.map((p) => v.services.agents.watchAsks(p)));
  return new Map(own.map((p, i) => [p, counts[i] ?? 0]));
}

// The PR watches of the viewer's own agents; an agent that doesn't answer has none here.
export async function ownWatches(v: View): Promise<Map<string, WatchView[]>> {
  const own = watchingAgents(v);
  const read = async (p: string): Promise<[string, WatchView[]]> => {
    try {
      return [p, (await v.services.agents.watches(p)).watches];
    } catch {
      return [p, []];
    }
  };
  return new Map(await Promise.all(own.map(read)));
}

// The background work of the viewer's own stacks that ran out of tries.
export async function failedJobs(v: View, comps: Companion[]): Promise<FailedJobs> {
  const own = shownProfiles(v.ctx).filter((p) => mine(v.ctx, p));
  const agents = new Map(
    await Promise.all(
      own.map(async (p): Promise<[string, Awaited<ReturnType<ViewServices['agents']['jobs']>>]> => [
        p,
        await v.services.agents.jobs(p, 'failed'),
      ]),
    ),
  );
  const host = shown(v.ctx, 'page.manage')
    ? (await v.services.host.snapshot()).jobs.filter((j) => j.state === 'failed')
    : [];
  const asks: FailedJobs['asks'] = [];
  const companions: FailedJobs['companions'] = [];
  for (const c of comps) {
    if (!mineCompanion(v.ctx, c.name)) continue;
    const [failedAsks, own] = await Promise.all([
      v.services.background.failedAsks(c.name),
      v.services.companionApi.jobs(c.name, 'failed'),
    ]);
    for (const j of failedAsks) asks.push([c.name, j]);
    for (const j of own) companions.push([c.name, j]);
  }
  return { agents, host, asks, companions };
}
