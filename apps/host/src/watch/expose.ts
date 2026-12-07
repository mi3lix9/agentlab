// Agents' public URLs ([public]): requests from ~/.agentlab/expose on each agent's own disk (read through SafeFolder,
// so an agent's symlink never sends root elsewhere). The agent is the one whose disk the file is on, never one the
// request names, so an agent can only add or remove its own routes. Each change rewrites the routes' state
// (<data>/state/public-routes.json), the edge's file (<data>/rendered/edge/public.yml, which Traefik watches: live
// without an apply), the hub's view (<data>/rendered/public-routes.json) and each agent's own list
// (~/.agentlab/exposed.json). No Cloudflare call: `agentctl apply` set the tunnel and wildcard DNS up once.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  checkExpose,
  EXPOSED_FILE,
  parseState,
  PUBLIC_EDGE_FILE,
  PUBLIC_STATE,
  PUBLIC_VIEW,
  publicEdgeText,
  publicView,
  withoutRoute,
  withRoute,
  type ClusterJson,
  type PublicRoute,
} from '@agentlab/cluster';
import { writeFileAtomic } from '@agentlab/files';
import { SafeFolder } from '@agentlab/files/safe';
import { MAX_PER_TICK, MAX_REQUEST_BYTES, RESULTS_DIR } from '@agentlab/requests';
import { EXPOSE_DIR, parseExposeRequest, type ExposeRequest } from '@agentlab/requests/expose';
import type { Host } from '../context.ts';

export interface Answer {
  ok: boolean;
  message: string;
  url?: string;
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

export function loadRoutes(host: Host): PublicRoute[] {
  return parseState(readText(join(host.paths.state, PUBLIC_STATE)));
}

function writeIfChanged(path: string, text: string, mode = 0o644): void {
  if (readText(path) === text) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, text, { mode });
}

const listed = new WeakMap<Host, string>(); // what the agents' lists were last written from

// The state, the edge's routes, the hub's view and each agent's own list, from `routes`. Each file is written only
// when it differs (so one changed or removed by hand comes back within a second); the agents' lists only when the
// routes, the cluster's [public] or its agents changed.
export function publish(host: Host, routes: PublicRoute[]): void {
  const cluster = host.cluster();
  writeIfChanged(join(host.paths.state, PUBLIC_STATE), `${JSON.stringify({ routes }, null, 2)}\n`, 0o600);
  writeIfChanged(join(host.paths.rendered, PUBLIC_EDGE_FILE), publicEdgeText(cluster, routes));
  const view = publicView(cluster, routes);
  writeIfChanged(join(host.paths.rendered, PUBLIC_VIEW), `${JSON.stringify(view, null, 2)}\n`);
  const key = JSON.stringify([cluster.public, cluster.agents.map((a) => [a.id, a.path]), view]);
  if (listed.get(host) === key) return;
  for (const a of cluster.agents) {
    const home = join(a.path, 'home');
    if (!a.path || !existsSync(home)) continue;
    try {
      using folder = new SafeFolder(home, dirname(EXPOSED_FILE), { create: true });
      const mine = view.filter((r) => r.agent === a.id);
      const text = JSON.stringify({ enabled: cluster.public.enabled, routes: mine }, null, 2);
      if (folder.read('exposed.json') !== text) folder.write('exposed.json', text);
    } catch (error) {
      host.store.event('agent', `${a.id}: public routes list not written`, String(error), false);
    }
  }
  listed.set(host, key);
}

// One request of `agent`'s: the routes after it and the answer.
export function decide(
  cluster: ClusterJson,
  agent: string,
  request: ExposeRequest,
  routes: PublicRoute[],
): [PublicRoute[], Answer] {
  if (request.action === 'unexpose') {
    if (!routes.some((r) => r.agent === agent && r.name === request.name)) {
      return [routes, { ok: false, message: `you have no public route named ${request.name.slice(0, 40)}` }];
    }
    return [withoutRoute(routes, agent, request.name), { ok: true, message: `${request.name} is no longer public` }];
  }
  const checked = checkExpose(cluster, agent, { name: request.name, port: request.port, path: request.path }, routes);
  if (!checked.ok) return [routes, { ok: false, message: checked.why }];
  const url = `https://${checked.host}${checked.route.path}`;
  return [withRoute(routes, checked.route), { ok: true, message: `port ${request.port} is public at ${url}`, url }];
}

function answer(host: Host, agent: string, home: string, id: string, action: string, name: string, a: Answer): void {
  try {
    using results = new SafeFolder(home, RESULTS_DIR, { create: true });
    results.writeJson(`${id}.json`, { id, action, name, ...a, at: Date.now() });
  } catch {
    // its results folder is broken: the feed still says why
  }
  host.store.event('agent', `${agent}: ${action} ${name.slice(0, 40)}`, a.message, a.ok);
}

const TMP_KEPT_S = 60;

// One round over every agent's expose folder, then the files brought up to date (a changed pattern or agent too).
export function exposeIntake(host: Host): void {
  let routes = loadRoutes(host);
  const answers: (() => void)[] = []; // after the files are written, so an ok means the route is served
  const cluster = host.cluster();
  for (const a of cluster.agents) {
    const home = join(a.path, 'home');
    if (!a.path || !existsSync(home)) continue;
    let folder: SafeFolder;
    try {
      folder = new SafeFolder(home, EXPOSE_DIR);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        host.store.event('agent', `${a.id}: expose folder refused`, code ?? String(error), false);
      }
      continue;
    }
    using requests = folder;
    for (const name of requests.names().slice(0, MAX_PER_TICK)) {
      if (name.endsWith('.tmp') && Date.now() / 1000 - requests.mtime(name) < TMP_KEPT_S) continue;
      const bytes = requests.isFile(name) ? requests.readBytes(name, MAX_REQUEST_BYTES + 1) : undefined;
      requests.remove(name);
      if (!bytes) continue;
      const parsed = parseExposeRequest(name, bytes);
      if (!parsed.ok) {
        const id = parsed.id;
        if (id) {
          answers.push(() => {
            answer(host, a.id, home, id, '', '', { ok: false, message: parsed.why });
          });
        }
        continue;
      }
      const r = parsed.request;
      const [next, said] = decide(cluster, a.id, r, routes);
      routes = next;
      answers.push(() => {
        answer(host, a.id, home, r.id, r.action, r.name, said);
      });
    }
  }
  publish(host, routes);
  for (const say of answers) say();
}
