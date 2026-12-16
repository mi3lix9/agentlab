// The agents' screens, the hub's side: each agent's card, the All agents page and an agent's own page. Hidden or
// out-of-scope things are left out here, never sent to the browser.
import { agents as agentsOf, isHostAgent, ownerOf } from '@agentlab/platform/cluster';
import { mine, shown, shownProfiles, type Ctx, type View } from '@/features/display/index.ts';
import { byStack, domainOf, healthy, stackRow, type AgentState, type StackRow } from '@/core/utils/stacks.ts';
import type { Companion } from '@/features/companions/index.ts';
import { waiting } from '@/features/inbox/index.ts';
import type { Summary } from '@/features/agents/client.ts';
import { ACCOUNTS, links, poolMb } from './cluster.ts';
import { agentStates, chatLink, converts, ownT3Ready, shownCompanions } from './view.ts';

type Json = Record<string, unknown>;

// The agents' shared memory in use: the host agent's memory is the machine's, not the pool's.
export function poolMemory(sums: Map<string, Summary | null>, v: View): Json {
  let used = 0;
  for (const [n, s] of sums) if (!isHostAgent(v.ctx.cluster, n)) used += s?.resources.usedMB ?? 0;
  return { usedMB: used, poolMB: poolMb(v.ctx.cluster) };
}

// An agent's own stack carries the agent's state: its containers up is not yet "fine".
export function withState(stack: StackRow, states: Map<string, AgentState>): StackRow {
  const state = stack.profile ? states.get(stack.profile) : undefined;
  return stack.role === 'agent' && state !== undefined ? { ...stack, state } : stack;
}

// `comps`: the viewer's companions; the card lists this agent's.
export function agentCard(v: View, n: string, s: Summary | null, comps: Companion[]): Json {
  const host = isHostAgent(v.ctx.cluster, n);
  if (!s) return host ? { name: n, online: false, host } : { name: n, online: false, mine: mine(v.ctx, n) }; // a starting or stopped agent is still someone's
  const l = links(v.ctx.cluster, n, v.ctx.host);
  const r = s.resources;
  const card: Json = {
    name: n,
    online: true,
    mine: mine(v.ctx, n), // an admin sees others' cards without their ways in
    onboarded: s.onboarded,
    accounts: Object.entries(ACCOUNTS).map(([key, label]) => ({ key, label, ...s.accounts[key] })),
    connectors: Object.entries(s.connectors).map(([key, c]) => ({ key, ...c })),
    // the host agent is reached by its T3 alone: no terminal, files or browser view behind the gate
    links: host
      ? { chat: chatLink(v, n) }
      : { chat: chatLink(v, n), terminal: l.terminal, files: l.files, browser: s.browserUp ? l.browser : null },
    companions: comps
      .filter((c) => c.profile === n)
      .map((c) => ({
        name: c.name,
        display: c.display,
        app: c.app,
        apps: c.apps.map((a) => a.id),
        live: c.state === 'live',
      })),
  };
  if (host) card['host'] = true;
  if (shown(v.ctx, 'agent.resources') && r.usedMB !== null) {
    card['resources'] = {
      usedMB: r.usedMB,
      limitMB: r.limitMB,
      running: r.running,
      waiting: r.waiting,
      paused: r.paused,
    };
  }
  return card;
}

export async function agents(v: View): Promise<Json> {
  const [sums] = await Promise.all([v.services.agents.summaries(shownProfiles(v.ctx)), ownT3Ready(v)]);
  const comps = shownCompanions(v);
  const states = agentStates(await v.services.host.snapshot(), sums);
  const out: Json = { agents: [...sums].map(([n, s]) => ({ ...agentCard(v, n, s, comps), state: states.get(n) })) };
  if (shown(v.ctx, 'agent.resources')) out['memory'] = poolMemory(sums, v);
  return out;
}

export async function agent(v: View, prof: string): Promise<Json> {
  const [s, snapshot] = await Promise.all([v.services.agents.summary(prof), v.services.host.snapshot()]);
  const comps = shownCompanions(v, prof);
  const host = isHostAgent(v.ctx.cluster, prof);
  const states = agentStates(snapshot, new Map([[prof, s]]));
  const groups = byStack(v.ctx.cluster, snapshot.containers.items);
  const sids = [...groups.keys()]
    .filter((sid) => domainOf(v.ctx.cluster, sid)[0] === prof)
    .sort(
      (x, y) => Number(domainOf(v.ctx.cluster, x)[1] !== 'agent') - Number(domainOf(v.ctx.cluster, y)[1] !== 'agent'),
    );
  const out: Json = {
    agent: { ...agentCard(v, prof, s, comps), state: states.get(prof) },
    up: host ? s !== null : sids.length > 0 && sids.every((sid) => (groups.get(sid) ?? []).every(healthy)),
    companions: comps.map((c) => ({
      name: c.name,
      display: c.display,
      app: c.app,
      apps: c.apps,
      state: c.state,
      tasks: c.task_count, // all of them, not the window
      working: c.tasks.filter((t) => t.status === 'working').length,
      waiting: waiting(v.ctx, c),
    })),
  };
  // the host agent has no container stack and no person's disk: its owner's disk is their container agent's
  if (shown(v.ctx, 'agent.containers') && !host) {
    out['containers'] = sids.map((sid) => withState(stackRow(v.ctx.cluster, sid, groups.get(sid) ?? []), states));
  }
  const people = new Map(Object.entries(snapshot.usage?.people ?? {}).map(([k, d]) => [k.toLowerCase(), d]));
  const perPerson = v.ctx.cluster.storage.mode === 'per-person' && !host;
  out['disk'] = perPerson ? (people.get(ownerOf(v.ctx.cluster, prof)) ?? null) : null;
  out['convert'] = host ? null : (converts(v, snapshot.usage, prof)[0] ?? null);
  out['owner'] = agentsOf(v.ctx.cluster).get(prof)?.owner ?? '';
  out['mine'] = mine(v.ctx, prof); // as the routes' own.{0} gate decides it
  return out;
}

// The agent's own Accounts page minus hidden items, plus its browser link.
export function accountsPage(ctx: Ctx, prof: string, page: Json): Json {
  const out = { ...page };
  if (!shown(ctx, 'agent.env')) delete out['env'];
  out['browserUrl'] = page['browserUp'] ? links(ctx.cluster, prof, ctx.host).browser : null;
  return out;
}
