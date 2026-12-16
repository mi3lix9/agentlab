// Caches in a home that only speed things up and come back on demand, trimmed by the cleanup in every agent's home (on
// the host, as root, through open folders: the agent can write there) and in the host agent's. Claude's and Codex's
// transcripts (.claude/projects, .codex/sessions) are not caches: the scan handles them on their own terms.
export const CACHE_DAYS = 14; // an entry untouched this long goes; while the home is past its cap, at once

export interface Cache {
  path: string; // in the home
  // downloads: each entry goes once untouched; versions: every entry but the newest of each kind goes once untouched
  keep: 'downloads' | 'versions';
  unlinked?: boolean; // only entries none of whose files are linked elsewhere too (removing those frees nothing)
  why: string;
}

export const CACHES: readonly Cache[] = [
  {
    path: '.bun/install/cache',
    keep: 'downloads',
    unlinked: true, // its files are hardlinked into node_modules: such an entry is in use, and frees nothing
    why: "bun's downloads no node_modules uses; an install fetches them again",
  },
  { path: '.npm/_cacache', keep: 'downloads', why: "npm's downloads; an install fetches them again" },
  { path: '.cache/pip', keep: 'downloads', why: "pip's downloads and built wheels" },
  { path: '.cache/uv', keep: 'downloads', why: "uv's downloads and built wheels" },
  { path: '.cache/node-gyp', keep: 'downloads', why: 'Node headers, fetched again by the next native build' },
  { path: '.cache/go-build', keep: 'downloads', why: "Go's build cache" },
  { path: '.cache/dotslash', keep: 'downloads', why: 'tools dotslash fetches again when they are run' },
  { path: '.cache/claude-cli-nodejs', keep: 'downloads', why: "Claude Code's MCP server logs" },
  {
    path: '.cache/ms-playwright',
    keep: 'versions',
    why: 'browsers of earlier Playwright versions; `playwright install` fetches one again',
  },
  { path: '.local/share/claude/versions', keep: 'versions', why: "Claude Code's earlier versions; it runs the newest" },
];

// chromium-1255 -> chromium, 2.1.339 -> '' (one kind), .links -> .links
const kindOf = (name: string): string => name.replace(/-?\d[\d.]*$/, '');

function versionOrder(a: string, b: string): number {
  const nums = (s: string): number[] => (/\d[\d.]*$/.exec(s)?.[0] ?? '').split('.').map(Number);
  const [x, y] = [nums(a), nums(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface Use {
  last: number; // epoch ms a file in it was last read (where the disk keeps read times) or anything written
  bytes: number; // what removing it frees: files linked nowhere else
  linked: boolean; // a file in it is linked elsewhere too
}

// The names that stay whatever their age: for `versions`, the newest of each kind.
export function newestKept(names: readonly string[], keep: Cache['keep']): Set<string> {
  const newest = new Set<string>();
  if (keep !== 'versions') return newest;
  const byKind = new Map<string, string>();
  for (const n of names) {
    const best = byKind.get(kindOf(n));
    if (best === undefined || versionOrder(n, best) > 0) byKind.set(kindOf(n), n);
  }
  for (const n of byKind.values()) newest.add(n);
  return newest;
}
