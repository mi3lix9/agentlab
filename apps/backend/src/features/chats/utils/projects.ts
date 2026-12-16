// Where a new T3 chat starts: one route() for every chat the companion starts, each answer explicit.
// Every T3 project has a kind: work (a codebase: the only places a chat is ever routed to), home (a companion's own
// folder, /workspace/companions/<name>: never chat work, so its own name in an ask leads nowhere), none (folderless).
// Every route says by what it was chosen (strongest first): repo (a review: its repository's project), named (the ask
// names it), channel (named after it), thread (the thread mentions it), topic (shared words with its past chats),
// default, checkout (a review of a repository with no project), earlier (a task from before routes were recorded).
import type { RouteBy } from '@agentlab/core/companion-model';
import { ROUTE_BY } from '@agentlab/core/companion-model';
import { namesWord } from '@agentlab/platform/utils/text';
import { basename, relative } from 'node:path';
import type { Route } from '@/features/tasks/index.ts';
import * as t3 from './bridge-client.ts';

// What the companion process tells the routing when it starts (companions/utils/process.ts, from its config).
export interface Config {
  name: string; // this companion's name: it names no project
  defaultProject: () => string; // the default project setting, as it is now
}

let configured: Config | undefined;

export function configure(config: Config): void {
  configured = config;
}

function config(): Config {
  if (!configured) throw new Error('the routing is not configured: the companion entry does it at start');
  return configured;
}

export type Kind = 'work' | 'home' | 'none';
export type Purpose = 'task' | 'ask' | 'review' | 'errand' | 'draft';
export const PURPOSES: Readonly<Record<Purpose, readonly RouteBy[]>> = {
  task: ['named', 'thread', 'topic', 'default'],
  ask: ['named', 'thread', 'topic', 'default'],
  review: ['repo', 'checkout'],
  errand: ['default'],
  draft: ['default'],
};
export const HOMES = '/workspace/companions/';

const STOP = new Set(
  `this that with from your have will what when where which their there about into fix fixed
fixing check update updates add adding remove make need please could would should still also just more
some than then them they were been being does done work working issue issues page bug bugs error
errors test tests daily audit review simplify simplification service services draft three thread`.split(/\s+/),
);

export interface Profile {
  title: string;
  root: string;
  names: Set<string>;
  vocab: Set<string>;
}

export function kindOf(title: string | null, root: string | null): Kind {
  const r = (root ?? '').replace(/\/+$/, '');
  if (!r || r === '/workspace' || title === 'No project' || title === 'workspace') return 'none';
  return `${r}/`.startsWith(HOMES) ? 'home' : 'work';
}

export function made(project: string, by: RouteBy, why: string): Route {
  if (!ROUTE_BY.includes(by)) throw new Error(`unknown route '${by}'`);
  return { project, by, why };
}

type Profiles = () => Map<string, Profile> | Promise<Map<string, Profile>>;

let profilesOf: Profiles = readProfiles;

// Tests read made-up projects.
export function useProfiles(fn: Profiles | null): void {
  profilesOf = fn ?? readProfiles;
}

// The route for a new chat; never throws for a known purpose and never lands outside a work project.
// byName (config.FEATURES route_by_name): only a name in the ask moves it off the default project; no guesses from
// words the thread or other chats share.
export async function route(purpose: Purpose, ask = '', context = '', repo = '', byName = false): Promise<Route> {
  let profiles = new Map<string, Profile>();
  let failed = '';
  try {
    profiles = await profilesOf();
  } catch (error) {
    failed = error instanceof Error ? error.name : 'Error';
  }
  const home = defaultOf(profiles);
  if (purpose === 'review') {
    const root = forRepo(profiles, repo);
    return root ? made(root, 'repo', repo) : made(home, 'checkout', `no project for ${repo}`);
  }
  if (PURPOSES[purpose].includes('named') && profiles.size) {
    const found = scored(profiles, ask, context);
    if (found && !(byName && found.by !== 'named')) return found;
  }
  return made(home, 'default', failed ? `T3 unreadable (${failed})` : 'nothing named a project');
}

// The default project setting, unless it is not a work project; then the shallowest work project.
function defaultOf(profiles: Map<string, Profile>): string {
  const want = config().defaultProject().replace(/\/+$/, '');
  if (kindOf('', want) === 'work') return want;
  const roots = [...profiles.values()].map((p) => p.root).sort((a, b) => a.length - b.length);
  return roots[0] ?? want;
}

// Topic words: 4+ letters, plurals folded, stop words dropped.
export function wordsOf(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.toLowerCase().matchAll(/(?<![\w-])[a-z]{4,}(?![\w-])/g)) {
    const word = m[0];
    const stem = word.length > 4 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word;
    if (!STOP.has(stem)) out.add(stem);
  }
  return out;
}

// Per work project: identifying names/paths/repos and distinctive words from its chat titles.
async function readProfiles(): Promise<Map<string, Profile>> {
  const rows = await t3.routing();
  const projs = new Map<string, [string, string]>();
  for (const p of rows.projects) {
    if (kindOf(p.title, p.root) === 'work') projs.set(p.id, [p.title ?? '', p.root ?? '']);
  }
  const titles = new Map<string, string[]>();
  const repos = new Map<string, Set<string>>();
  for (const r of rows.chats) {
    if (r.project === null || !projs.has(r.project)) continue;
    const list = titles.get(r.project) ?? [];
    list.push(r.title ?? '');
    titles.set(r.project, list);
    if (r.repos.length) repos.set(r.project, new Set([...(repos.get(r.project) ?? []), ...r.repos]));
  }
  return profilesFrom(projs, titles, repos);
}

// The profiles from what T3 says (kept apart from the read so tests can check the scoring).
export function profilesFrom(
  projs: Map<string, [string, string]>,
  titles: Map<string, string[]>,
  repos: Map<string, Set<string>>,
): Map<string, Profile> {
  const counts = new Map<string, Map<string, number>>([...projs.keys()].map((pid) => [pid, new Map()]));
  const total = [...titles.values()].reduce((n, ts) => n + ts.length, 0) || 1;
  for (const [pid, ts] of titles) {
    const c = counts.get(pid);
    if (!c) continue;
    for (const t of ts) for (const w of wordsOf(t)) c.set(w, (c.get(w) ?? 0) + 1);
  }
  const repoOwner = new Map<string, string>(); // repo -> its shallowest project
  for (const [pid, rs] of repos) {
    for (const r of rs) {
      const was = repoOwner.get(r);
      if (was === undefined || (projs.get(pid)?.[1].length ?? 0) < (projs.get(was)?.[1].length ?? 0))
        repoOwner.set(r, pid);
    }
  }
  const me = config().name.toLowerCase();
  const out = new Map<string, Profile>();
  for (const [pid, [title, root]] of projs) {
    const base = basename(root).toLowerCase();
    const rel = relative('/workspace', root).toLowerCase();
    const names = new Set([title.toLowerCase(), base, base.replaceAll('-', ' '), rel]);
    if (rel.includes('/')) names.add(rel.slice(rel.indexOf('/') + 1));
    for (const [r, own] of repoOwner) if (own === pid) names.add(r);
    out.set(pid, {
      title,
      root,
      names: new Set([...names].filter((n) => n.length >= 3 && n !== me)),
      vocab: new Set(),
    });
  }
  const nameWords = new Set([...out.values()].flatMap((p) => [...p.names].flatMap((n) => n.match(/[a-z]{4,}/g) ?? [])));
  const everyWord = new Set([...counts.values()].flatMap((c) => [...c.keys()]));
  const sumOf = (w: string, skip?: string): number =>
    [...counts].filter(([q]) => q !== skip).reduce((n, [, c]) => n + (c.get(w) ?? 0), 0);
  const common = new Set([...everyWord].filter((w) => sumOf(w) > 0.15 * total));
  for (const [pid, p] of out) {
    for (const [w, n] of counts.get(pid) ?? []) {
      if (n >= 2 && n > sumOf(w, pid) && !nameWords.has(w) && !common.has(w) && w !== me) p.vocab.add(w);
    }
  }
  return out;
}

// The work project for GitHub repo owner/name, or null.
function forRepo(profiles: Map<string, Profile>, repo: string): string | null {
  if (!repo) return null;
  const full = repo.toLowerCase();
  const name = full.split('/').at(-1) ?? full;
  const byRepo = [...profiles.values()].filter((p) => p.names.has(full));
  const byName = [...profiles.values()].filter((p) => basename(p.root).toLowerCase() === name);
  const found = (byRepo.length ? byRepo : byName).sort((a, b) => a.root.length - b.root.length);
  return found[0]?.root ?? null;
}

// The best-evidenced work project as a route, or null when nothing points anywhere.
// A channel's name never counts: one channel (#engineering-core) carries work for many projects.
function scored(profiles: Map<string, Profile>, ask: string, context: string): Route | null {
  const askL = ask.toLowerCase();
  const ctxL = context.toLowerCase();
  const topicWords = wordsOf(`${ask} ${context}`);
  const scores: [number, number, string, RouteBy, string][] = [];
  for (const p of profiles.values()) {
    const names = [...p.names];
    const named = names.filter((n) => namesWord(n, askL));
    const inThread = names.filter((n) => namesWord(n, ctxL));
    const topical = [...p.vocab].filter((w) => topicWords.has(w)).sort();
    const score =
      100 * Number(named.length > 0) + 5 * inThread.length + (topical.length >= 2 ? Math.min(topical.length, 6) : 0);
    if (!score) continue;
    if (named[0] !== undefined) scores.push([score, p.root.length, p.root, 'named', `the ask names "${named[0]}"`]);
    else if (inThread[0] !== undefined)
      scores.push([score, p.root.length, p.root, 'thread', `the thread mentions "${inThread[0]}"`]);
    else scores.push([score, p.root.length, p.root, 'topic', topical.slice(0, 4).join(', ')]);
  }
  // Python sorts the tuples in reverse: highest score, then the longer root, then the larger name
  scores.sort((a, b) => b[0] - a[0] || b[1] - a[1] || (a[2] < b[2] ? 1 : a[2] > b[2] ? -1 : 0));
  const best = scores[0];
  if (!best || best[0] < 2) return null;
  return made(best[2], best[3], best[4]);
}
