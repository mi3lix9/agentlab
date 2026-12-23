// Measuring the budget on the host (as root): the pool by what its filesystem holds, the folders kept in it with du,
// agentlab's images from Docker's own accounting, journald from journalctl, and on WSL the distro's disk.
import { diskOf, PART_OF, poolFolders, summarize, type Budget, type Disk, type PartKey } from '@agentlab/core/storage';
import { existsSync, readFileSync, readdirSync, statSync, statfsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Effect } from 'effect';
import { SpawnError } from '../io/errors.ts';
import { sizeBytes, type ClusterJson } from '../cluster/index.ts';
import { BUILDER, buildCacheBytes, imageBytes, SystemDf, volumeBytes } from './docker.ts';
import { onWsl } from './wsl.ts';

export const CONTAINER_LOGS = '/var/lib/docker/containers';
export const MOUNTS = '/proc/self/mounts';

// A folder kept in the pool: where it belongs ('' for none) and its subvolume there, once made.
export interface Kept {
  part: PartKey;
  path: string;
  sub: string;
}

export interface Places {
  budget: number; // bytes
  pools: string[]; // the agents' disks' mount points (the shared pool, or the people's disks)
  folders: string[]; // the agents' plain folder, when there is no disk
  btrfs: boolean; // that folder is on btrfs, where du counts compressed and shared data in full
  kept: Kept[];
  root: string; // the WSL distro's disk to measure ('' off WSL)
}

export function placesOf(c: ClusterJson, wsl = onWsl()): Places {
  const pools =
    c.storage.mode === 'per-person'
      ? [...new Set(c.agents.map((a) => a.storage_unit).filter(Boolean))]
      : c.storage.pool_size
        ? [join(c.data, 'agents')]
        : [];
  const folders = pools.length ? [] : [join(c.data, 'agents')];
  return {
    budget: sizeBytes(c.storage.budget || '100g'),
    pools,
    folders,
    btrfs: folders.some(onBtrfs),
    kept: poolFolders(c.data, c.host_agent?.folder ?? '').map(([name, path, sub]) => ({
      part: PART_OF[name],
      path,
      sub,
    })),
    root: wsl ? '/' : '',
  };
}

// The device a path's filesystem is mounted from (the last, longest mount over it), '' when unknown.
export function sourceOf(path: string, mounts = MOUNTS): string {
  const target = resolve(path);
  let best = '';
  let source = '';
  let lines: string[];
  try {
    lines = readFileSync(mounts, 'utf8').split('\n');
  } catch {
    return '';
  }
  for (const line of lines) {
    const [dev, at] = line.split(/\s+/);
    if (!dev || !at) continue;
    if ((target === at || target.startsWith(at === '/' ? '/' : `${at}/`)) && at.length >= best.length) {
      best = at;
      source = dev;
    }
  }
  return source;
}

export type Run = (argv: string[], timeoutMs?: number) => { code: number; out: string };

// A program that cannot be started answers 127, as a shell says it.
export const runEffect = (argv: string[], timeoutMs = 600_000): Effect.Effect<{ code: number; out: string }> =>
  Effect.try({
    try: () => {
      const p = Bun.spawnSync(argv, { stdout: 'pipe', stderr: 'ignore', timeout: timeoutMs });
      return { code: p.exitCode, out: p.stdout.toString() };
    },
    catch: (cause) => new SpawnError({ argv, cause }),
  }).pipe(Effect.orElseSucceed(() => ({ code: 127, out: '' })));

export const run: Run = (argv, timeoutMs) => Effect.runSync(runEffect(argv, timeoutMs));

// Blocks a file holds on disk (a sparse image counts what it has written), 0 when missing.
export function allocated(path: string): number {
  try {
    return statSync(path).blocks * 512;
  } catch {
    return 0;
  }
}

// Bytes on disk under `path`, one filesystem; 0 when missing.
export function du(path: string, sh: Run = run): number {
  if (!path || !existsSync(path)) return 0;
  const { out } = sh(['du', '-sxB1', path]);
  const n = Number(out.split('\t')[0]);
  return Number.isFinite(n) ? n : 0;
}

const BTRFS_MAGIC = 0x9123683e;

function onBtrfs(path: string): boolean {
  try {
    return statfsSync(path).type === BTRFS_MAGIC;
  } catch {
    return false;
  }
}

// Bytes in use on the filesystem holding `path`.
export function fsUsed(path: string): number {
  const s = statfsSync(path);
  return (s.blocks - s.bfree) * s.bsize;
}

// journalctl --disk-usage: "Archived and active journals take up 485.7M in the file system."
export function journalBytes(sh: Run = run): number {
  const m = /take up ([\d.]+[KMGT]?)/.exec(sh(['journalctl', '--disk-usage'], 30_000).out);
  return m?.[1] ? sizeBytes(m[1]) : 0;
}

// Every container's json-file log (the rendered stacks rotate theirs).
export function containerLogBytes(dir = CONTAINER_LOGS): number {
  let n = 0;
  let ids: string[];
  try {
    ids = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const id of ids) {
    try {
      for (const f of readdirSync(join(dir, id))) if (f.includes('-json.log')) n += allocated(join(dir, id, f));
    } catch {
      // gone meanwhile
    }
  }
  return n;
}

export function dockerDf(sh: Run = run): SystemDf | null {
  const { code, out } = sh(['docker', 'system', 'df', '-v', '--format', 'json'], 120_000);
  if (code !== 0) return null;
  try {
    return SystemDf.parse(JSON.parse(out));
  } catch {
    return null;
  }
}

// What each agent's folder holds on disk, by the storage scan ({agent: bytes}).
export type Stored = ReadonlyMap<string, number>;

// How old the scan may be and still stand in for du over the agents' folders (it runs every 3 h).
const STORED_MAX_AGE_MS = 6 * 3_600_000;

// The scan's bytes while they are fresh enough (its time in epoch ms: usage.json has seconds), else none: then du counts every folder.
export function freshStored(stored: Stored, scanAtMs: number, nowMs = Date.now()): Stored {
  return nowMs - scanAtMs <= STORED_MAX_AGE_MS ? stored : new Map();
}

// The agents' folder: on btrfs what the scan found stored, and du for a folder in it that the scan has not seen (a new
// agent's, one left behind).
function agentsBytes(folder: string, p: Places, stored: Stored, sh: Run): number {
  if (!p.btrfs || !stored.size || !existsSync(folder)) return du(folder, sh);
  return readdirSync(folder).reduce((n, name) => n + (stored.get(name) ?? du(join(folder, name), sh)), 0);
}

// The pool holds its agents and the folders kept in it: those count as their own parts, so the agents' part is what
// the pool's filesystem holds less them. A folder not moved in yet counts where it is; so does the build cache in
// Docker's own builder, where there is no pool for it.
export function measureParts(
  p: Places,
  sh: Run = run,
  mounts = MOUNTS,
  stored: Stored = new Map(),
): Partial<Record<PartKey, number>> {
  const df = dockerDf(sh);
  const pools = new Set(p.pools.map((m) => sourceOf(m, mounts)).filter(Boolean));
  const inPool = (path: string): boolean => Boolean(path) && pools.has(sourceOf(path, mounts));
  const held = p.pools.reduce((n, m) => n + (existsSync(m) ? fsUsed(m) : 0), 0);
  const out: Partial<Record<PartKey, number>> = {};
  let moved = 0;
  let cacheInPool = false;
  for (const k of p.kept) {
    const where = k.path || (existsSync(k.sub) ? k.sub : '');
    const bytes = du(where, sh);
    out[k.part] = (out[k.part] ?? 0) + bytes;
    if (inPool(where)) moved += bytes;
    if (k.part === 'build-cache' && where) cacheInPool = true;
  }
  if (!cacheInPool) out['build-cache'] = df ? buildCacheBytes(df) : 0;
  out.volumes = (out.volumes ?? 0) + (df ? volumeBytes(df) : 0);
  return {
    ...out,
    pool: Math.max(0, held - moved) + p.folders.reduce((n, f) => n + agentsBytes(f, p, stored, sh), 0),
    images: df ? imageBytes(df) : 0,
    logs: journalBytes(sh) + containerLogBytes(),
  };
}

// The build cache the GC holds to its cap: agentlab's builder's, once its folder is in the pool, else Docker's own.
export function buildCache(c: ClusterJson, df: SystemDf, sh: Run = run): { builder: string; bytes: number } {
  const sub = poolFolders(c.data, '').find(([name]) => name === 'build-cache')?.[2] ?? '';
  return existsSync(sub) ? { builder: BUILDER, bytes: du(sub, sh) } : { builder: '', bytes: buildCacheBytes(df) };
}

// The disk `root` is on, as the levels read it; null for none.
export function diskAt(root: string): Disk | null {
  if (!root) return null;
  try {
    const s = statfsSync(root);
    return diskOf(s.blocks * s.bsize, s.bavail * s.bsize);
  } catch {
    return null;
  }
}

// `at` is in the caller's unit: agentctl keeps epoch seconds (its default), the backend passes epoch ms.
export function measure(p: Places, sh: Run = run, at = Date.now() / 1000, stored?: Stored): Budget {
  return summarize(p.budget, measureParts(p, sh, MOUNTS, stored), at, diskAt(p.root));
}
