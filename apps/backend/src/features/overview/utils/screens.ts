// The shell's screens: the menu, Home, the live board, the activity feed and search. Hidden or out-of-scope things are
// left out here, never sent to the browser.
import { createHash } from 'node:crypto';
import { agents as agentsOf, companions, displayName, isHostAgent } from '@agentlab/platform/cluster';
import {
  agentStates,
  askingChats,
  chatLink,
  converts,
  docketNeeds,
  failedJobs,
  myDisk,
  ownT3Ready,
  ownWatchAsks,
  ownWatches,
  poolMemory,
  shownCompanions,
  withState,
} from '@/features/agents/index.ts';
import {
  agentKey,
  as,
  mine,
  mineCompanion,
  person,
  shown,
  shownCompanion,
  shownProfiles,
  type View,
} from '@/features/display/index.ts';
import { AGENT_STACK, byDomain, byStack, healthy, stackRow } from '@/core/utils/stacks.ts';
import { count, needs, waiting } from '@/features/inbox/index.ts';
import { now as clockNow } from '@/core/utils/clock.ts';
import { text as asText } from '@/core/utils/shapes.ts';
import type { Companion } from '@/features/companions/index.ts';
import type { Snapshot } from '@/core/host-client.ts';
import { reviewSummary } from '@/features/companions/index.ts';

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
  const [snapshot] = await Promise.all([v.services.host.snapshot(), ownT3Ready(v)]);
  const items = snapshot.containers.items;
  const profiles = shownProfiles(v.ctx);
  const comps = shownCompanions(v);
  const [sums, docket, watchAsks] = await Promise.all([
    v.services.agents.summaries(profiles),
    docketNeeds(v),
    ownWatchAsks(v),
  ]);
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
    attention: count(v.ctx, comps, askingChats(v), snapshot.usage, docket, watchAsks),
    agents,
    colors,
    allAgents: shown(v.ctx, 'page.agents'),
    channels: shown(v.ctx, 'page.channels'),
    system,
    display: !v.ctx.display.presenting,
  };
}

export async function overview(v: View): Promise<Json> {
  const [snapshot] = await Promise.all([v.services.host.snapshot(), ownT3Ready(v)]);
  const profiles = shownProfiles(v.ctx);
  const sums = await v.services.agents.summaries(profiles);
  const states = agentStates(snapshot, sums);
  const comps = shownCompanions(v);
  const out: Json = {};
  if (shown(v.ctx, 'overview.tiles')) {
    // the people's agents are counted; the host agent is shown on its own, up or down
    const people = [...states].filter(([name]) => !isHostAgent(v.ctx.cluster, name));
    const hostState = [...states].find(([name]) => isHostAgent(v.ctx.cluster, name))?.[1];
    const tiles: Json = {
      agents: {
        online: people.filter(([, s]) => s === 'online').length,
        total: [...sums.keys()].filter((name) => !isHostAgent(v.ctx.cluster, name)).length,
        link: shown(v.ctx, 'page.agents'),
        off: people.filter(([, s]) => s !== 'online').map(([name, state]) => ({ name, state })), // named on the tile
      },
    };
    if (hostState !== undefined) tiles['host'] = { state: hostState };
    const first = comps[0];
    if (first) {
      const appNames = new Set(comps.flatMap((c) => c.apps.filter((a) => a.connected !== false).map((a) => a.name)));
      const appIds = new Set(comps.flatMap((c) => c.apps.filter((a) => a.state !== 'paused').map((a) => a.id)));
      tiles['companions'] = {
        live: comps.filter((c) => c.state === 'live').length,
        total: comps.length,
        waiting: comps.reduce((a, c) => a + waiting(v.ctx, c), 0),
        link: v.services.companions.url(first.name),
        apps: [...appNames].sort(),
        appIds: [...appIds].sort(), // the apps they are on, for their icons (not the paused ones)
      };
    }
    const [disk, label] = myDisk(v, snapshot.usage);
    if (label) {
      tiles['disk'] = disk;
      tiles['diskLabel'] = label;
    }
    if (shown(v.ctx, 'agent.resources')) tiles['memory'] = poolMemory(sums, v);
    out['tiles'] = tiles;
    out['converts'] = converts(v, snapshot.usage);
  }
  if (shown(v.ctx, 'overview.needs')) {
    const [docket, failed, watches] = await Promise.all([docketNeeds(v), failedJobs(v, comps), ownWatches(v)]);
    const who = person(v.ctx);
    const phone = who ? v.services.push.reregister(who) : null;
    const chats = askingChats(v);
    out['needs'] = needs(v.ctx, { summaries: sums, comps, chats, snapshot, docket, failed, phone, watches });
    out['snoozed'] = v.services.inbox.snoozed(v.ctx.viewer.email); // the rows this person put off for later
  }
  if (shown(v.ctx, 'overview.activity')) out['activity'] = feed(v, comps, snapshot, 40).slice(0, 14);
  if (shown(v.ctx, 'companion.pulls')) out['reviews'] = comps.map(reviewSummary).filter((r) => r !== null);
  if (shown(v.ctx, 'overview.stacks') && shown(v.ctx, 'page.services')) {
    const groups = byStack(v.ctx.cluster, snapshot.containers.items);
    out['stacks'] = {
      at: snapshot.containers.at,
      rows: byDomain(v.ctx.cluster, (a) => shown(v.ctx, agentKey(a)), [...groups.keys()]).flatMap(([, sids]) =>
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

// The feed, newest first: the viewer's own companions' events (an admin sees no one else's: they hold the owner's
// private words and the messages sent) and, for an admin, the server's (storage, deploys, secrets, restarts; never its
// rescans), at most `each` of every source, each with the filter it falls under.
function feed(v: View, comps: Companion[], snapshot: Snapshot, each: number): Json[] {
  const events: Json[] = [];
  for (const c of comps) {
    if (!mineCompanion(v.ctx, c.name)) continue;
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
  let events = feed(v, shownCompanions(v), await v.services.host.snapshot(), 200);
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
    const db = v.services.companions.db(name);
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
    const pulls = v.services.companions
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
export async function now(v: View): Promise<Json> {
  if (!shown(v.ctx, 'overview.now')) return { agents: [] };
  await ownT3Ready(v);
  const own = shownProfiles(v.ctx).filter((p) => mine(v.ctx, p));
  const agents = own.map((p) => {
    const live = v.services.t3.live(p);
    const chat = chatLink(v, p);
    // each running chat's title and link: only its owner reads this
    const chats = live.chats.map((c) => ({ ...c, link: v.services.t3.threadLink(p, c.thread) || chat }));
    return { name: p, chat, ...live, chats };
  });
  return { agents, at: clockNow() };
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

// The same of a list of a companion's kept board, which is the same list until its database changes.
const listPrints = new WeakMap<object, string>();
function listPrint(list: object): string {
  const print = listPrints.get(list) ?? fingerprint(list);
  listPrints.set(list, print);
  return print;
}

// A fingerprint of each live screen the viewer may have open (/api/events tells the page which changed, so it
// refetches only those): the menu, the live board, Home (with the activity, the agents' states and cards), and each of
// their companions' pages (its tasks, decisions and events; not its heartbeat's clock). Docket's pages are told by
// its changes feed instead (changes.service.ts); its counts on the menu and Home are kept until that feed says they
// changed.
export async function changes(v: View): Promise<Record<string, string>> {
  const snapshot = await v.services.host.snapshot();
  const home = await overview(v);
  const seen = snapshot.containers.items.map((r) => [r.name, r.state, healthy(r)]); // not when the watcher looked
  const out: Record<string, string> = {
    nav: fingerprint(await nav(v)),
    now: fingerprint((await now(v))['agents']),
    overview: fingerprint({ ...home, stacks: seen }, calm),
  };
  for (const c of shownCompanions(v)) {
    const own = mineCompanion(v.ctx, c.name);
    const lists = [c.tasks, c.events, c.polls, c.pulls, ...(own ? [c.decisions] : [])].map(listPrint);
    out[`companion:${c.name}`] = fingerprint({ state: c.state, apps: c.apps, asks: c.asks, lists });
  }
  return out;
}
