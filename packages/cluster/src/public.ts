// Public URLs ([public] in cluster.toml): an agent publishes one of its ports on a hostname made from the cluster's
// pattern. The host sets Cloudflare up once (agentctl apply: its own tunnel, wildcard DNS); agents ask for routes in
// request files the host checks (apps/host watch/expose.ts), and the edge serves them on an entrypoint of their own,
// `public`, which no other router uses. Everything here is pure, shared by agentctl, the host, the hub and the agent.
import { z } from 'zod';
import { LABEL } from './names.ts';
import type { ClusterJson } from './schema.ts';

export const NAME_SLOT = '{name}';
export const AGENT_SLOT = '{agent}';
export const PUBLIC_ENTRYPOINT = 'public';
export const PUBLIC_EDGE_PORT = 8091; // the edge's `public` entrypoint, inside its container only (no host port)
export const PUBLIC_EDGE = `http://edge:${PUBLIC_EDGE_PORT}`; // where the public tunnel sends every request
export const PUBLIC_STATE = 'public-routes.json'; // under <data>/state: the routes agents asked for
export const PUBLIC_EDGE_FILE = 'edge/public.yml'; // under <data>/rendered: the edge's routes for them (live)
export const PUBLIC_VIEW = 'public-routes.json'; // under <data>/rendered: what the hub shows
export const EXPOSED_FILE = '.agentlab/exposed.json'; // under the agent's home: its own routes, for `agentlab exposed`
export const MAX_ROUTES = 20; // per agent
export const ROUTE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?$/; // 1-24 characters, a DNS label's
export const ROUTE_PATH = /^\/[A-Za-z0-9._~\-/]{0,99}$/;
export const T3_PORT = 3773;
// A path a prefix rule must never pass: a dot segment, or a dot, slash or backslash still encoded, which the
// upstream may resolve after routing (Traefik 3.3 doesn't normalize first), walking out of the exposed prefix.
export const TRAVERSAL = String.raw`(?i)(^|/)\.{1,2}(/|$)|%2e|%2f|%5c|\\`;
export const T3_HOOKS = '/api/hooks/'; // T3's port is public only under here: its webhooks, never its app
// The agent's own services that must never be public; T3 (above) only for its webhooks.
export const DENIED_PORTS: Readonly<Record<number, string>> = {
  3456: 'the account pool',
  5900: 'the browser (VNC)',
  6080: 'the browser view',
  7681: 'the terminal',
  8790: 'the Accounts app',
  8792: 'code mode',
  9222: "Chrome's debugging port",
};
// The headers the edge's gate signs: a public request must never carry them to an agent.
export const STRIPPED = [
  'X-Agentlab-User',
  'X-Agentlab-Admin',
  'X-Agentlab-Agent',
  'X-Agentlab-Proof',
  'X-Agentlab-Site',
  'X-Agentlab-Target',
];
const STRIP = 'public-strip';

export const PublicCfg = z.object({ enabled: z.boolean(), zone: z.string(), hostname: z.string() });
export type PublicCfg = z.infer<typeof PublicCfg>;
export const PUBLIC_OFF: PublicCfg = { enabled: false, zone: '', hostname: '' };

export const PublicRoute = z.object({
  agent: z.string(),
  name: z.string().regex(ROUTE_NAME),
  port: z.number().int().min(1).max(65535),
  path: z.string(), // '' for every path
  at: z.number(), // epoch ms it was asked for: the older wins a clash
});
export type PublicRoute = z.infer<typeof PublicRoute>;
export const PublicState = z.object({ routes: z.array(PublicRoute) });
export type PublicState = z.infer<typeof PublicState>;

function count(text: string, part: string): number {
  return text.split(part).length - 1;
}

// Why a hostname pattern can't be used ([] when it can): {name} once in the first label, {agent} once; together in
// one label only with dashes between them (route names then have none, so no two agents' names can meet); under zone.
export function patternProblems(pattern: string, zone: string): string[] {
  const where = '[public] hostname';
  if (!pattern) return [`${where} is required when [public] enabled = true, e.g. "{name}-{agent}.example.com"`];
  const out: string[] = [];
  if (pattern !== pattern.toLowerCase()) out.push(`${where} must be lowercase`);
  if (count(pattern, NAME_SLOT) !== 1 || count(pattern, AGENT_SLOT) !== 1) {
    out.push(`${where} must hold ${NAME_SLOT} and ${AGENT_SLOT} once each`);
    return out;
  }
  const labels = pattern.split('.');
  const first = labels[0] ?? '';
  if (!first.includes(NAME_SLOT))
    out.push(`${where}: ${NAME_SLOT} must be in the first label (DNS wildcards cover one)`);
  if (first.includes(AGENT_SLOT)) {
    const [a, b] = [first.indexOf(NAME_SLOT), first.indexOf(AGENT_SLOT)];
    const between = a < b ? first.slice(a + NAME_SLOT.length, b) : first.slice(b + AGENT_SLOT.length, a);
    if (!/^-+$/.test(between))
      out.push(`${where}: ${NAME_SLOT} and ${AGENT_SLOT} in one label need a "-" between them`);
  }
  const sample = pattern.replaceAll(NAME_SLOT, 'n').replaceAll(AGENT_SLOT, 'a');
  if (sample.split('.').some((l) => !LABEL.test(l)) || labels.length < 3) {
    out.push(`${where} must be a host name under the zone, e.g. "{name}-{agent}.example.com"`);
  }
  if (zone && !sample.endsWith(`.${zone}`)) out.push(`${where} must end in .${zone} ([public] zone)`);
  return out;
}

// The zone when [public] doesn't name one: [cloudflare] zone when the pattern is under it, else its last two labels.
export function zoneFor(pattern: string, cloudflareZone: string): string {
  if (cloudflareZone && pattern.endsWith(`.${cloudflareZone}`)) return cloudflareZone;
  return pattern.split('.').slice(-2).join('.');
}

// {name} and {agent} share a label: route names may not hold a dash.
export function flat(pattern: string): boolean {
  return (pattern.split('.')[0] ?? '').includes(AGENT_SLOT);
}

export function routeHost(pattern: string, agent: string, name: string): string {
  return pattern.replace(NAME_SLOT, name).replace(AGENT_SLOT, agent);
}

// The names DNS and the tunnel cover: per agent, the pattern with its first label a wildcard (once for a flat one).
export function wildcards(cluster: Pick<ClusterJson, 'agents'> & { public: PublicCfg }): string[] {
  const pub = cluster.public;
  if (!pub.enabled || !pub.hostname) return [];
  const hosts = cluster.agents.map((a) => `*.${routeHost(pub.hostname, a.id, 'x').split('.').slice(1).join('.')}`);
  return [...new Set(hosts)].sort();
}

export function nameProblem(pattern: string, name: string): string {
  if (!ROUTE_NAME.test(name))
    return `'${name.slice(0, 40)}' is no route name: 1-24 lowercase letters, digits and dashes`;
  if (flat(pattern) && name.includes('-'))
    return `'${name}' may not hold a dash on this cluster (its hostnames are flat)`;
  return '';
}

export interface Ask {
  name: string;
  port: number;
  path?: string | undefined;
}

export type Checked = { ok: true; route: PublicRoute; host: string } | { ok: false; why: string };

// The host's check of one agent's request: the agent is the one whose disk it came from, never one the request names.
export function checkExpose(
  cluster: Pick<ClusterJson, 'agents' | 'domain' | 'hub_domain'> & { public: PublicCfg },
  agent: string,
  ask: Ask,
  routes: readonly PublicRoute[],
  now = Date.now(),
): Checked {
  const pub = cluster.public;
  if (!pub.enabled || !pub.hostname) return { ok: false, why: 'public URLs are off on this cluster ([public])' };
  if (!cluster.agents.some((a) => a.id === agent)) return { ok: false, why: `no agent ${agent}` };
  const named = nameProblem(pub.hostname, ask.name);
  if (named) return { ok: false, why: named };
  const { port } = ask;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, why: 'the port must be 1-65535' };
  const denied = DENIED_PORTS[port];
  if (denied) return { ok: false, why: `port ${port} is ${denied}, which is never public` };
  let path = ask.path ?? '';
  if (path && (!ROUTE_PATH.test(path) || /(^|\/)\.{1,2}(\/|$)/.test(path)))
    return { ok: false, why: 'the path must start with / (letters, digits, ._~-/) and have no . or .. segment' };
  if (port === T3_PORT) {
    if (path && !path.startsWith(T3_HOOKS)) return { ok: false, why: `T3's port is public only under ${T3_HOOKS}` };
    path ||= T3_HOOKS;
  }
  const host = routeHost(pub.hostname, agent, ask.name);
  if (!LABEL.test(host.split('.')[0] ?? ''))
    return { ok: false, why: `${host}: its first label is over 63 characters` };
  const own = new Set([cluster.domain, cluster.hub_domain, ...cluster.agents.map((a) => a.pair_host)]);
  if (own.has(host)) return { ok: false, why: `${host} is one of the cluster's own names` };
  const clash = routes.find((r) => r.agent !== agent && routeHost(pub.hostname, r.agent, r.name) === host);
  if (clash) return { ok: false, why: `${host} is taken` };
  const mine = routes.filter((r) => r.agent === agent);
  if (!mine.some((r) => r.name === ask.name) && mine.length >= MAX_ROUTES) {
    return { ok: false, why: `an agent may have ${MAX_ROUTES} public routes: remove one first` };
  }
  return { ok: true, route: { agent, name: ask.name, port, path, at: now }, host };
}

// A route added or replaced (same agent and name), or removed; the list kept in the order asked.
export function withRoute(routes: readonly PublicRoute[], route: PublicRoute): PublicRoute[] {
  const kept = routes.filter((r) => !(r.agent === route.agent && r.name === route.name));
  return [...kept, route];
}

export function withoutRoute(routes: readonly PublicRoute[], agent: string, name: string): PublicRoute[] {
  return routes.filter((r) => !(r.agent === agent && r.name === name));
}

export interface Live {
  route: PublicRoute;
  host: string;
  url: string;
  upstream: string;
}

// The routes the edge serves now: agents that still exist, names the pattern still takes, the oldest of a clash.
export function liveRoutes(
  cluster: Pick<ClusterJson, 'agents'> & { public: PublicCfg },
  routes: readonly PublicRoute[],
): Live[] {
  const pub = cluster.public;
  if (!pub.enabled || !pub.hostname) return [];
  const agents = new Map(cluster.agents.map((a) => [a.id, a]));
  const seen = new Set<string>();
  const out: Live[] = [];
  for (const route of [...routes].sort((x, y) => x.at - y.at)) {
    const a = agents.get(route.agent);
    if (!a || nameProblem(pub.hostname, route.name) || DENIED_PORTS[route.port]) continue;
    if (route.port === T3_PORT && !route.path.startsWith(T3_HOOKS)) continue;
    const host = routeHost(pub.hostname, route.agent, route.name);
    if (seen.has(host) || !LABEL.test(host.split('.')[0] ?? '')) continue;
    seen.add(host);
    out.push({ route, host, url: `https://${host}${route.path}`, upstream: `${a.upstream}:${route.port}` });
  }
  return out;
}

// Traefik's routes for them: on the `public` entrypoint only, each router naming it (a router without entryPoints
// would join every entrypoint), the gate's headers removed.
export function publicEdge(
  cluster: Pick<ClusterJson, 'agents'> & { public: PublicCfg },
  routes: readonly PublicRoute[],
): Record<string, unknown> {
  const routers: Record<string, unknown> = {};
  const services: Record<string, unknown> = {};
  for (const { route, host, upstream } of liveRoutes(cluster, routes)) {
    const id = `public-${route.agent}_${route.name}`; // '_' is in neither an agent id nor a route name
    let rule = `Host(\`${host}\`)`;
    if (route.path) rule += ` && PathPrefix(\`${route.path}\`) && !PathRegexp(\`${TRAVERSAL}\`)`;
    routers[id] = { entryPoints: [PUBLIC_ENTRYPOINT], rule, service: id, middlewares: [STRIP] };
    services[id] = { loadBalancer: { servers: [{ url: upstream }], passHostHeader: true } };
  }
  const middlewares = {
    [STRIP]: { headers: { customRequestHeaders: Object.fromEntries(STRIPPED.map((h) => [h, ''])) } },
  };
  return { http: { routers, services, middlewares } };
}

// The file the edge watches: JSON is YAML, so the host and agentctl write the same bytes without a YAML library.
export function publicEdgeText(
  cluster: Pick<ClusterJson, 'agents'> & { public: PublicCfg },
  routes: readonly PublicRoute[],
): string {
  return `# GENERATED from <data>/state/${PUBLIC_STATE} (agentlab expose); do not edit\n${JSON.stringify(publicEdge(cluster, routes), null, 2)}\n`;
}

export interface ViewRoute {
  agent: string;
  name: string;
  port: number;
  path: string;
  url: string;
}

// What the hub and the agent see: each live route and its URL.
export function publicView(
  cluster: Pick<ClusterJson, 'agents'> & { public: PublicCfg },
  routes: readonly PublicRoute[],
): ViewRoute[] {
  return liveRoutes(cluster, routes).map(({ route, url }) => ({
    agent: route.agent,
    name: route.name,
    port: route.port,
    path: route.path,
    url,
  }));
}

// The state file's routes; anything unreadable is no routes (the host rewrites it on the next change).
export function parseState(text: string | undefined): PublicRoute[] {
  if (!text) return [];
  try {
    const parsed = PublicState.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data.routes : [];
  } catch {
    return [];
  }
}
