// agentlab's one disk budget ([storage] budget): the agents' pool is that size, and everything agentlab writes that can
// live in it does (the agents, the host agent's home, backups, the build cache, releases, the queues, its Docker
// volumes), so the pool is the one physical cap. Outside it stay only Docker's shared store (agentlab's image layers,
// kept to current + previous, and the containers' logs, rotated) and, on WSL, the distro's own disk, watched with the
// same levels: 80% warns, 95% blocks new builds and heavy jobs. The host's watcher measures it, agentctl and the hub
// read it.
import { z } from 'zod';
import { gigabytes } from './size-rules.ts';

export const WARN_AT = 80; // % of the pool, the WSL disk or an agent's share: the owner is pushed, the agent told in its T3
export const BLOCK_AT = 95; // %: builds, deploys and heavy jobs are refused until space is freed
export const STALE_MS = 15 * 60 * 1000; // an older measurement is taken again before it decides a build
export const STALE_S = STALE_MS / 1000; // the same in agentctl's seconds
// A disk with this little free warns or blocks whatever its %: the WSL disk can fill before the pool does.
export const WARN_FREE = 8e9;
export const BLOCK_FREE = 4e9;

export const PART_KEYS = [
  'pool',
  'host-agent',
  'backups',
  'build-cache',
  'volumes',
  'releases',
  'queues',
  'images',
  'logs',
] as const;
export type PartKey = (typeof PART_KEYS)[number];

// What lives outside the pool, in Docker's store that the host's other stacks share: capped by GC (images: current
// and previous) and rotation (logs), not by bytes, and left out of the pool's %.
export const OUTSIDE: ReadonlySet<PartKey> = new Set(['images', 'logs']);

export const LABELS: Record<PartKey, string> = {
  pool: 'Agents',
  'host-agent': 'Host agent',
  backups: 'Backups',
  'build-cache': 'Build cache',
  volumes: "agentlab's Docker volumes",
  releases: 'Releases',
  queues: 'Queues',
  images: 'Docker images (outside the pool)',
  logs: 'Logs (outside the pool)',
};

// Each part's share of the pool in %, adding up to 100: a soft cap (a warning past it, and what the GC prunes to).
export const SHARES: Record<PartKey, number> = {
  pool: 72,
  'host-agent': 12,
  backups: 3,
  'build-cache': 8,
  volumes: 2,
  releases: 2,
  queues: 1,
  images: 0,
  logs: 0,
};

// Each part's cap in bytes (0 outside the pool).
export function caps(budget: number): Record<PartKey, number> {
  const out = {} as Record<PartKey, number>;
  for (const key of PART_KEYS) out[key] = Math.floor((budget * SHARES[key]) / 100);
  return out;
}

export const Level = z.enum(['ok', 'warn', 'block']);
export type Level = z.infer<typeof Level>;

export function levelOf(used: number, total: number): Level {
  if (total <= 0) return 'ok';
  const pct = (100 * used) / total;
  return pct >= BLOCK_AT ? 'block' : pct >= WARN_AT ? 'warn' : 'ok';
}

const RANK: Record<Level, number> = { ok: 0, warn: 1, block: 2 };
export function worst(a: Level, b: Level): Level {
  return RANK[a] >= RANK[b] ? a : b;
}

export const Part = z.object({
  key: z.enum(PART_KEYS),
  label: z.string(),
  bytes: z.number(),
  cap: z.number(),
  inPool: z.boolean().default(true),
});
export type Part = z.infer<typeof Part>;

// The WSL distro's disk (its ext4.vhdx, capped at the budget plus [wsl] disk_headroom): the pool's image, Docker's
// store and the OS share it. `pct` is how full it reads against the levels: its used %, raised to WARN_AT or BLOCK_AT
// once less than WARN_FREE or BLOCK_FREE is left.
export const Disk = z.object({ size: z.number(), used: z.number(), free: z.number(), pct: z.number(), level: Level });
export type Disk = z.infer<typeof Disk>;

export function diskOf(size: number, free: number): Disk {
  const used = Math.max(0, size - free);
  const byFree = free < BLOCK_FREE ? BLOCK_AT : free < WARN_FREE ? WARN_AT : 0;
  const pct = Math.max(size > 0 ? Math.round((1000 * used) / size) / 10 : 0, byFree);
  return { size, used, free, pct, level: levelOf(pct, 100) };
}

export const Budget = z.object({
  // when it was measured, in the unit of whoever holds it: epoch ms in the host and the hub, epoch seconds in usage.json and
  // in agentctl (which reads it there)
  at: z.number(),
  budget: z.number(), // bytes: the pool's size
  used: z.number(), // in the pool
  pct: z.number(), // of the pool
  pool: Level, // the pool's own level
  level: Level, // the worst of the pool's and the WSL disk's: what warns and blocks
  parts: z.array(Part),
  wsl: Disk.nullable().default(null),
});
export type Budget = z.infer<typeof Budget>;

export function summarize(
  budget: number,
  bytes: Partial<Record<PartKey, number>>,
  at: number,
  wsl: Disk | null = null,
): Budget {
  const cap = caps(budget);
  const parts = PART_KEYS.map((key) => ({
    key,
    label: LABELS[key],
    bytes: bytes[key] ?? 0,
    cap: cap[key],
    inPool: !OUTSIDE.has(key),
  }));
  const used = parts.filter((p) => p.inPool).reduce((n, p) => n + p.bytes, 0);
  const pct = budget > 0 ? Math.round((1000 * used) / budget) / 10 : 0;
  const pool = levelOf(used, budget);
  return { at, budget, used, pct, pool, level: wsl ? worst(pool, wsl.level) : pool, parts, wsl };
}

// The parts in the pool past their own share.
export function overCap(b: Budget): Part[] {
  return b.parts.filter((p) => p.inPool && p.cap > 0 && p.bytes > p.cap);
}

export function gb(bytes: number): string {
  return `${gigabytes(bytes, bytes >= 1e10 ? 0 : 1, 'decimal')} GB`;
}

// The biggest parts in the pool, as "agents 30 GB, host agent 12 GB, build cache 2.0 GB".
export function largest(b: Budget, n = 3): string {
  return b.parts
    .filter((p) => p.inPool)
    .sort((x, y) => y.bytes - x.bytes)
    .slice(0, n)
    .map((p) => `${p.label.toLowerCase()} ${gb(p.bytes)}`)
    .join(', ');
}

// What is full, as one sentence: the pool, the WSL disk, or both.
export function fullness(b: Budget): string {
  const pool = `agentlab's pool uses ${gb(b.used)} of its ${gb(b.budget)} budget (${b.pct}%)`;
  const wsl = b.wsl ? `the WSL disk has ${gb(b.wsl.free)} free of ${gb(b.wsl.size)} (${b.wsl.pct}% full)` : '';
  if (!wsl || b.wsl?.level === 'ok') return pool;
  return b.pool === 'ok' ? wsl : `${pool}, and ${wsl}`;
}

// Why `what` (a build, a deploy, a heavy job) may not start, or null: the pool or the WSL disk is at its block level,
// or `adding` more bytes would not fit in the pool or would take the WSL disk to its block level.
export function refusal(b: Budget, what: string, adding = 0): string | null {
  const fitsPool = b.used + adding <= b.budget;
  const fitsWsl = !b.wsl || b.wsl.free - adding >= BLOCK_FREE;
  if (b.level !== 'block' && fitsPool && fitsWsl) return null;
  let why = `${fullness(b)}; the limit for new work is ${BLOCK_AT}%`;
  if (b.level !== 'block' && !fitsPool)
    why = `it needs about ${gb(adding)} and agentlab's pool uses ${gb(b.used)} of its ${gb(b.budget)} budget`;
  else if (b.level !== 'block' && b.wsl)
    why = `it needs about ${gb(adding)} and the WSL disk has ${gb(b.wsl.free)} free`;
  return `${what} refused: ${why}. Largest: ${largest(b)}. Free space (sudo agentctl storage clean) or raise [storage] budget.`;
}

// Where the host keeps agentctl's releases and its Bun (the launcher keeps them current).
export const RELEASES = '/opt/agentlab/releases';
export const BUN_ROOT = '/opt/agentlab/bun';
// both, as poolFolders takes them (a test passes its own)
export const ROOTS = { releases: RELEASES, bun: BUN_ROOT };

// The folders agentlab keeps inside the agents' pool (<data>/agents, a shared pool image), each a btrfs subvolume in
// POOL_DIR, bound where it belongs at boot (agentlab-disks); the build cache and the Docker volumes have no place
// outside and are used where they are. No agent id starts with a dot, so none is an agent's folder.
export const POOL_DIR = '.agentlab';
export const POOL_FOLDERS = ['host-agent', 'backups', 'queues', 'releases', 'bun', 'build-cache', 'volumes'] as const;
export type PoolFolderName = (typeof POOL_FOLDERS)[number];

// The budget's part each folder counts in.
export const PART_OF: Record<PoolFolderName, PartKey> = {
  'host-agent': 'host-agent',
  backups: 'backups',
  queues: 'queues',
  releases: 'releases',
  bun: 'releases',
  'build-cache': 'build-cache',
  volumes: 'volumes',
};

// [name, where it belongs ('' for none), its subvolume in the pool]; the host agent's only while it is on.
export function poolFolders(
  data: string,
  hostAgentFolder: string,
  roots: typeof ROOTS = ROOTS,
): [PoolFolderName, string, string][] {
  const where: Record<PoolFolderName, string> = {
    'host-agent': hostAgentFolder,
    backups: `${data}/backups`,
    queues: `${data}/queues`,
    releases: roots.releases,
    bun: roots.bun,
    'build-cache': '',
    volumes: '',
  };
  return POOL_FOLDERS.filter((name) => name !== 'host-agent' || hostAgentFolder).map((name) => [
    name,
    where[name],
    `${data}/agents/${POOL_DIR}/${name}`,
  ]);
}
