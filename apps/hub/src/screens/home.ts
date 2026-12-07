// The shell's screens: the menu, Home, the live board, the activity feed, search, the agents and an agent's page.
// Hidden or out-of-scope things are left out here, never sent to the browser.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PUBLIC_VIEW } from '@agentlab/cluster';
import {
  ACCOUNTS,
  agents as agentsOf,
  companions,
  displayName,
  isHostAgent,
  links,
  owner,
  poolMb,
} from '../cluster.ts';
import { as, mine, mineCompanion, shown, shownCompanion, type Ctx } from '../ctx.ts';
import {
  AGENT_STACK,
  byDomain,
  byStack,
  domainOf,
  healthy,
  stackRow,
  type AgentState,
  type StackRow,
} from '../domains.ts';
import { count, needs, waiting } from '../needs.ts';
import { now as nowSeconds, text as asText } from '../shapes.ts';
import type { Companion } from '../store/companions.ts';
import type { Summary } from '../upstream/agents.ts';
import type { Snapshot } from '../upstream/host.ts';
import {
  agentStates,
  askingChats,
  chatLink,
  converts,
  docketNeeds,
  failedJobs,
  myDisk,
  shownCompanions,
  shownProfiles,
  type View,
} from './common.ts';
import { reviewSummary } from './companion.ts';

type Json = Record<string, unknown>;

const SYSTEM: [string, string, string][] = [
  ['jobs', '/jobs', 'Jobs'],
  ['manage', '/manage', 'Manage agents'],
  ['services', '/services', 'Services'],
  ['config', '/config', 'Configs'],
  ['storage', '/storage', 'Storage'],
  ['cleanup', '/cleanup', 'Cleanup'],
  ['secrets', '/secrets', 'Secrets'],
  ['notifications', '/notifications', 'Notifications'],
];

export async function nav(v: View): Promise<Json> {
  const snapshot = await v.hub.host.snapshot();
  const items = snapshot.containers.items;
  const profiles = shownProfiles(v);
  const comps = shownCompanions(v);
  const [sums, docket] = await Promise.all([v.hub.agents.summaries(profiles), docketNeeds(v)]);
  const states = agentStates(snapshot, sums);
  const agents = profiles.map((p) => {
    const host = isHostAgent(v.ctx.cluster, p);
    const entry: Json = {
      name: p,
      up: host ? states.get(p) === 'online' : items.some((r) => r.stack === `${AGENT_STACK}${p}` && healthy(r)),
      state: states.get(p),
      companions: comps
        .filter((c) => c.profile === p)
        .map((c) => ({ name: c.name, display: c.display, live: c.state === 'live', waiting: waiting(v.ctx, c) })),
      // the viewer's own agent (an admin sees others' too, without their insides)
      mine: mine(v.ctx, p),
    };
    if (host) entry['host'] = true; // root on the machine, above the people's agents
    return entry;
  });
  const [disk] = myDisk(v, snapshot.usage);
  const system: Json[] = [];
  for (const [key, path, label] of SYSTEM) {
    if (!shown(v.ctx, `page.${key}`)) continue;
    const entry: Json = { key, path, label };
    if (key === 'services') entry['count'] = items.filter((r) => !healthy(r)).length;
    if (key === 'manage')
      entry['count'] = snapshot.jobs.filter((j) => j.state === 'waiting' || j.state === 'active').length;
    if (key === 'storage' && disk) entry['note'] = `${((100 * disk.used) / disk.size).toFixed(0)}%`;
    if (key === 'cleanup' && snapshot.jobs.some((j) => j.name.startsWith('janitor') && j.state === 'active'))
      entry['note'] = 'Running';
    system.push(entry);
  }
  if (shown(v.ctx, 'overview.activity')) system.push({ key: 'activity', path: '/activity', label: 'Activity' });
  const all = agentsOf(v.ctx.cluster);
  const colors: Record<string, string> = {};
  for (const p of profiles) {
    const color = all.get(p)?.color;
    if (color) colors[p] = color;
  }
  return {
    attention: count(v.ctx, comps, askingChats(v), snapshot.usage, docket),
    agents,
    colors,
    allAgents: shown(v.ctx, 'page.agents'),
    system,
    display: !v.ctx.display.presenting,
  };
}

// The agents' shared memory in use: the host agent's memory is the machine's, not the pool's.
function memory(sums: Map<string, Summary | null>, v: View): Json {
  let used = 0;
  for (const [n, s] of sums) if (!isHostAgent(v.ctx.cluster, n)) used += s?.resources.usedMB ?? 0;
  return { usedMB: used, poolMB: poolMb(v.ctx.cluster) };
}

// An agent's own stack carries the agent's state: its containers up is not yet "fine".
function withState(stack: StackRow, states: Map<string, AgentState>): StackRow {
  const state = stack.profile ? states.get(stack.profile) : undefined;
  return stack.role === 'agent' && state !== undefined ? { ...stack, state } : stack;
}

export async function overview(v: View): Promise<Json> {
  const snapshot = await v.hub.host.snapshot();
  const profiles = shownProfiles(v);
  const sums = await v.hub.agents.summaries(profiles);
  const states = agentStates(snapshot, sums);
  const comps = shownCompanions(v);
  const out: Json = {};
  if (shown(v.ctx, 'overview.tiles')) {
    const tiles: Json = {
      agents: {
        online: [...states.values()].filter((s) => s === 'online').length,
        total: sums.size,
        link: shown(v.ctx, 'page.agents'),
        off: [...states].filter(([, s]) => s !== 'online').map(([name, state]) => ({ name, state })), // named on the tile
      },
    };
    const first = comps[0];
    if (first) {
      const appNames = new Set(comps.flatMap((c) => c.apps.filter((a) => a.connected !== false).map((a) => a.name)));
      const appIds = new Set(comps.flatMap((c) => c.apps.filter((a) => a.state !== 'paused').map((a) => a.id)));
      tiles['companions'] = {
        live: comps.filter((c) => c.state === 'live').length,
        total: comps.length,
        waiting: comps.reduce((a, c) => a + waiting(v.ctx, c), 0),
        link: v.hub.companions.url(first.name),
        apps: [...appNames].sort(),
        appIds: [...appIds].sort(), // the apps they are on, for their icons (not the paused ones)
      };
    }
    const [disk, label] = myDisk(v, snapshot.usage);
    if (label) {
      tiles['disk'] = disk;
      tiles['diskLabel'] = label;
    }
    if (shown(v.ctx, 'agent.resources')) tiles['memory'] = memory(sums, v);
    out['tiles'] = tiles;
    out['converts'] = converts(v, snapshot.usage);
  }
  if (shown(v.ctx, 'overview.needs')) {
    const [docket, failed] = await Promise.all([docketNeeds(v), failedJobs(v, comps)]);
    out['needs'] = needs(v.ctx, { summaries: sums, comps, chats: askingChats(v), snapshot, docket, failed });
    out['snoozed'] = v.hub.inbox.snoozed(v.ctx.viewer.email); // the rows this person put off for later
  }
  if (shown(v.ctx, 'overview.activity')) out['activity'] = feed(v, comps, snapshot, 40).slice(0, 14);
  if (shown(v.ctx, 'companion.pulls')) out['reviews'] = comps.map(reviewSummary).filter((r) => r !== null);
  if (shown(v.ctx, 'overview.stacks') && shown(v.ctx, 'page.services')) {
    const groups = byStack(v.ctx.cluster, snapshot.containers.items);
    out['stacks'] = {
      at: snapshot.containers.at,
      rows: byDomain(v.ctx, [...groups.keys()]).flatMap(([, sids]) =>
        sids.map((sid) => withState(stackRow(v.ctx.cluster, sid, groups.get(sid) ?? []), states)),
      ),
    };
  }
  return out;
}

// the Activity page's filters: the feed's kinds by what they are about (anything else is the agents')
const ACTIVITY_GROUPS: Record<string, ReadonlySet<string>> = {
  storage: new Set(['storage', 'alert', 'cleanup']),
  deploys: new Set(['deploy', 'secret', 'restart']),
};
export const ACTIVITY_FILTERS = ['all', 'storage', 'companions', 'agents', 'deploys', 'failed'] as const;
export const ACTIVITY_PAGE = 25;

function groupOf(e: Json): string {
  if (e['source'] !== 'server' || e['kind'] === 'companion') return 'companions';
  for (const [g, kinds] of Object.entries(ACTIVITY_GROUPS)) if (kinds.has(String(e['kind']))) return g;
  return 'agents';
}

// The feed, newest first: the viewer's companions' events and, for an admin, the server's (storage, deploys, secrets,
// restarts; never its rescans), at most `each` of every source, each with the filter it falls under.
function feed(v: View, comps: Companion[], snapshot: Snapshot, each: number): Json[] {
  const events: Json[] = [];
  for (const c of comps) {
    for (const e of c.events.slice(0, each)) if (e.kind !== 'live') events.push({ ...e, source: c.name });
  }
  if (shown(v.ctx, 'page.services')) {
    for (const e of snapshot.events.slice(0, each)) if (e.kind !== 'scan') events.push({ ...e, source: 'server' });
  }
  return events
    .map((e): Json => ({ ...e, group: groupOf(e) }))
    .sort((a, b) => Number(b['at'] ?? 0) - Number(a['at'] ?? 0));
}

// A page of the whole feed (25 to a page, counted from 0) under one filter, with every filter's count.
export async function activity(v: View, show: string, page: number): Promise<Json> {
  let events = feed(v, shownCompanions(v), await v.hub.host.snapshot(), 200);
  const counts: Record<string, number> = { all: events.length };
  for (const f of ACTIVITY_FILTERS.slice(1)) {
    counts[f] = events.filter((e) => (f === 'failed' ? e['ok'] === false : e.group === f)).length;
  }
  if (show === 'failed') events = events.filter((e) => e['ok'] === false);
  else if ((ACTIVITY_FILTERS as readonly string[]).slice(1).includes(show))
    events = events.filter((e) => e.group === show);
  const last = Math.max(0, Math.floor((events.length - 1) / ACTIVITY_PAGE));
  const at = Math.min(Math.max(page, 0), last);
  return {
    events: events.slice(at * ACTIVITY_PAGE, (at + 1) * ACTIVITY_PAGE),
    total: events.length,
    page: at,
    counts,
  };
}

export const SEARCH_EACH = 6; // results of each kind per companion

// What the site search finds besides pages: the viewer's own companions' cases and tasks (title or who asked), the
// people who asked, and pull requests (number or title). Each with where it opens.
export function search(v: View, q: string): Json {
  const words = q.trim();
  const found: Json[] = [];
  if (words.length < 2) return { results: found };
  for (const [name, profile] of companions(v.ctx.cluster)) {
    if (!(shownCompanion(v.ctx, name) && mineCompanion(v.ctx, name))) continue;
    const base = `/agents/${profile}/${name}`;
    const display = displayName(v.ctx.cluster, name);
    const db = v.hub.companions.db(name);
    for (const t of db.find(words, SEARCH_EACH)) {
      found.push({
        kind: (t.party || 'owner') === 'owner' ? 'Task' : 'Case',
        label: t.title,
        hint: `${t.requester || 'You'} · ${display}`,
        to: `${base}/cases/${t.id}`,
      });
    }
    const people = db.tasks('all', 'any', undefined, 0, 0).counts.who;
    for (const who of people.filter((w) => w.name.toLowerCase().includes(words.toLowerCase())).slice(0, SEARCH_EACH)) {
      found.push({ kind: 'Person', label: who.name, hint: `${who.count} asked · ${display}`, to: `${base}#history` });
    }
    const number = words.replace(/^#+/, '');
    const pulls = v.hub.companions
      .companion(name)
      .pulls.filter(
        (p) =>
          (/^\d+$/.test(number) && asText(p['number']) === number) ||
          asText(p['title']).toLowerCase().includes(words.toLowerCase()),
      );
    for (const p of pulls.slice(0, SEARCH_EACH)) {
      found.push({
        kind: 'Pull request',
        label: `#${asText(p['number'])} ${asText(p['title'])}`,
        hint: display,
        to: `${base}/pulls?pr=${asText(p['number'])}`,
      });
    }
  }
  return { results: found };
}

// How busy each of the viewer's own agents is, as counts read from its T3 database (cheap: the page polls it every few
// seconds). Never what the chats are about, and never someone else's agent, admins included.
export function now(v: View): Json {
  if (!shown(v.ctx, 'overview.now')) return { agents: [] };
  const own = shownProfiles(v).filter((p) => mine(v.ctx, p));
  return { agents: own.map((p) => ({ name: p, chat: chatLink(v, p), ...v.hub.t3.live(p) })), at: nowSeconds() };
}

// The decisions waiting on this person at their own companions, one per case (its task, else the decision itself), as
// their phone's notification shows it: who waits and where, never the message; a tap opens it.
export function waitingCases(v: View, person: string): Record<string, Json> {
  const w: View = { ...v, ctx: as(v.ctx, person) };
  const out: Record<string, Json> = {};
  for (const c of shownCompanions(w)) {
    if (!mineCompanion(w.ctx, c.name)) continue;
    for (const d of c.decisions) {
      if (d.state !== 'waiting') continue;
      out[`${c.name}/${d.task || d.id}`] = {
        title: `${c.display} needs your OK`,
        body: d.who ? `${d.who} is waiting` : 'Open it to decide',
        url: `/?decision=${encodeURIComponent(`${c.name}/${d.id}`)}`,
      };
    }
  }
  return out;
}

// Memory as it drifts is no change worth a refetch of Home: counted in 512 MB steps (the safety poll shows the rest).
const calm = (k: string, x: unknown): unknown => (k === 'usedMB' && typeof x === 'number' ? Math.round(x / 512) : x);

function fingerprint(value: unknown, replacer?: (k: string, x: unknown) => unknown): string {
  return createHash('sha1').update(JSON.stringify(value, replacer)).digest('hex');
}

// A fingerprint of each live screen the viewer may have open (/api/events tells the page which changed, so it
// refetches only those): the menu, the live board, Home (with the activity, the agents' states and cards), and each of
// their companions' pages (its tasks, decisions and events; not its heartbeat's clock).
export async function changes(v: View): Promise<Record<string, string>> {
  const snapshot = await v.hub.host.snapshot();
  const home = await overview(v);
  const seen = snapshot.containers.items.map((r) => [r.name, r.state, healthy(r)]); // not when the watcher looked
  const out: Record<string, string> = {
    nav: fingerprint(await nav(v)),
    now: fingerprint(now(v)['agents']),
    overview: fingerprint({ ...home, stacks: seen }, calm),
    docket: (await docketNeeds(v))?.version ?? '', // any change: the open board, its boards and the inbox
  };
  for (const c of shownCompanions(v)) {
    const own = mineCompanion(v.ctx, c.name);
    const parts = { state: c.state, apps: c.apps, tasks: c.tasks, events: c.events, polls: c.polls, pulls: c.pulls };
    out[`companion:${c.name}`] = fingerprint({ ...parts, asks: c.asks, decisions: own ? c.decisions : [] });
  }
  return out;
}

// `comps`: the viewer's companions; the card lists this agent's.
export function agentCard(v: View, n: string, s: Summary | null, comps: Companion[]): Json {
  const host = isHostAgent(v.ctx.cluster, n);
  if (!s) return host ? { name: n, online: false, host } : { name: n, online: false };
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
  const sums = await v.hub.agents.summaries(shownProfiles(v));
  const comps = shownCompanions(v);
  const states = agentStates(await v.hub.host.snapshot(), sums);
  const out: Json = { agents: [...sums].map(([n, s]) => ({ ...agentCard(v, n, s, comps), state: states.get(n) })) };
  if (shown(v.ctx, 'agent.resources')) out['memory'] = memory(sums, v);
  return out;
}

export async function agent(v: View, prof: string): Promise<Json> {
  const [s, snapshot] = await Promise.all([v.hub.agents.summary(prof), v.hub.host.snapshot()]);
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
  out['disk'] = perPerson ? (people.get(owner(v.ctx.cluster, prof)) ?? null) : null;
  out['convert'] = host ? null : (converts(v, snapshot.usage, prof)[0] ?? null);
  out['owner'] = agentsOf(v.ctx.cluster).get(prof)?.owner ?? '';
  out['mine'] = mine(v.ctx, prof); // as the routes' own.{0} gate decides it
  out['public'] = v.ctx.cluster.public.enabled && !host ? publicRoutesOf(v.hub.env.rendered, prof) : [];
  return out;
}

// The agent's public routes ([public]), as the host's watcher last wrote them; [] when off or unreadable.
export function publicRoutesOf(
  rendered: string,
  prof: string,
): { name: string; port: number; path: string; url: string }[] {
  let list: unknown;
  try {
    list = JSON.parse(readFileSync(join(rendered, PUBLIC_VIEW), 'utf8')) as unknown;
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  return list
    .filter((r: unknown): r is Record<string, unknown> => typeof r === 'object' && r !== null)
    .filter((r) => r['agent'] === prof)
    .map((r) => ({
      name: String(r['name']),
      port: Number(r['port']),
      path: typeof r['path'] === 'string' ? r['path'] : '',
      url: String(r['url']),
    }));
}

// The agent's own Accounts page minus hidden items, plus its browser link.
export function accountsPage(ctx: Ctx, prof: string, page: Json): Json {
  const out = { ...page };
  if (!shown(ctx, 'agent.env')) delete out['env'];
  out['browserUrl'] = page['browserUp'] ? links(ctx.cluster, prof, ctx.host).browser : null;
  return out;
}
