// Folders agentlab keeps inside the agents' pool, so the pool's one image caps them with everything else: the host
// agent's folder, the backups, the queues, the releases and Bun, the build cache and the Docker volumes
// (@agentlab/core/storage poolFolders). Each is a btrfs subvolume in <data>/agents/.agentlab, bound where it belongs at
// boot by agentlab-disks (a shell script: Bun and the releases are in the pool), right after the pool; a unit that uses
// one waits for it.
//
// A folder that already holds files moves in a job of its own (agentlab-pool-<name>, a transient unit outside the host
// agent's, since the apply that starts it may run in the host agent's own terminal): it waits for agentctl's lock, so
// for that apply and any backup or update, copies while things run, stops what writes in it for the last changes (its
// units, and for the queues the containers that mount them), checks the copy, sets the folder aside as
// <path>.before-pool (never deleted: a person removes it), binds the copy in its place and starts what it stopped
// again. Any failure leaves the folder where it was; the copy so far stays for the next try.
import { BUN_ROOT, gb, poolFolders, RELEASES, type PoolFolderName } from '@agentlab/core/storage';
import { relative, resolve } from 'node:path';
import type { Cluster } from '@/core/config.ts';
import { CHECKOUT, self } from '@/core/util.ts';
import { hostagent } from '@/features/host-agent/index.ts';
import { HEADROOM, type Unit } from './disks.ts';

export interface PoolFolder {
  name: PoolFolderName;
  path: string; // where it belongs ('' for one used only in the pool)
  sub: string; // its subvolume in the pool
  units: string[]; // the host's units that use it: they wait for it at boot
  stop: string[]; // those stopped for a move's last changes
  containers: boolean; // a move stops the running containers that mount it for its last changes, and starts them again
  keys: string[]; // paths in it that must come across byte for byte (a folder: each file in it)
}

// where the host's releases and Bun are
export interface PoolRoots {
  releases: string;
  bun: string;
}

export const ROOTS: PoolRoots = { releases: RELEASES, bun: BUN_ROOT };
export const SYSTEMD = '/etc/systemd/system';
// the units that run from a release on Bun (the queue runs the host's Valkey, outside them)
const RUN_FROM_RELEASE = ['agentlab-watch.service', 'agentlab-throttle.service'];
export const QUEUE_UNIT = 'agentlab-queue.service';

// everything: hard links, ACLs, extended attributes, sparse files, owners by number; nothing from another filesystem
export const COPY = ['rsync', '-aHAXS', '--numeric-ids', '--delete', '-x'];
export const COPY_FOR_S = 6 * 3600;

export function foldersOf(cfg: Cluster, roots: PoolRoots = ROOTS): PoolFolder[] {
  const ha = cfg.host_agent;
  const home = relative(hostagent.folder(cfg), ha.home);
  const signIns = [...Object.values(hostagent.SIGN_INS), hostagent.POOL_CONFIG, hostagent.T3_DB, '.ssh'];
  const uses: Partial<Record<PoolFolderName, Pick<PoolFolder, 'units' | 'stop' | 'containers'>>> = {
    'host-agent': { units: [hostagent.UNIT], stop: [hostagent.UNIT], containers: false },
    queues: { units: [QUEUE_UNIT], stop: [QUEUE_UNIT], containers: true },
    // only agentctl writes them, and the move holds its lock: the units reading them keep running
    releases: { units: RUN_FROM_RELEASE, stop: [], containers: false },
    bun: { units: RUN_FROM_RELEASE, stop: [], containers: false },
  };
  return poolFolders(cfg.data, ha.enabled ? hostagent.folder(cfg) : '', roots).map(([name, path, sub]) => ({
    name,
    path,
    sub,
    units: [],
    stop: [],
    containers: false,
    ...uses[name],
    keys: name === 'host-agent' ? signIns.map((rel) => `${home}/${rel}`) : [],
  }));
}

export function pool(cfg: Cluster): string {
  return `${cfg.data}/agents`;
}

export function beforePool(f: PoolFolder): string {
  return `${f.path}.before-pool`;
}

export function jobUnit(name: string): string {
  return `agentlab-pool-${name}`;
}

// Why the agents' storage cannot hold folders at all, or '': it must be a shared pool image.
export function notSharedPool(cfg: Cluster): string {
  const st = cfg.storage;
  return st.mode !== 'shared' || !st.pool_size
    ? "the agents' storage is not a shared pool image ([storage] pool_size)"
    : '';
}

export function notMounted(cfg: Cluster): string {
  return `the pool is not mounted at ${pool(cfg)}`;
}

// Why the pool (mounted, with filesystem `fs`) cannot hold folders, or ''.
export function notBtrfs(fs: string): string {
  return fs === 'btrfs' ? '' : `the pool is ${fs || 'of no known filesystem'}, not btrfs`;
}

// Why `f` (`bytes` on disk) can't move into the pool when the pool has `free` bytes available, or ''.
export function tooBig(bytes: number, free: number): string {
  const need = Math.ceil(bytes * HEADROOM);
  return need > free
    ? `the pool has ${gb(free)} free and the copy needs ${gb(need)}: free some of the pool, or raise [storage] budget`
    : '';
}

// The job's transient unit: in the agents' pool slice, its page cache capped, outside the host agent's unit.
export function moveJob(configPath: string, name: string): string[] {
  return [
    'systemd-run',
    '--unit',
    jobUnit(name),
    '--collect',
    '--quiet',
    '-p',
    'Slice=agentlab.slice',
    '-p',
    'MemoryHigh=2G',
    '-p',
    'MemoryMax=3G',
    '-p',
    'MemorySwapMax=0',
    '-p',
    'Nice=10',
    `--setenv=AGENTLAB_CHECKOUT=${CHECKOUT}`,
    ...self(),
    '--config',
    resolve(configPath),
    'storage',
    'into-pool',
    name,
  ];
}

// What agentlab-disks mounts at boot, one per line: "image <file> <mount point>" for each storage image, then
// "bind <subvolume> <path>" for each folder kept in the pool (bound once it is there).
export function mountsPath(cfg: Cluster): string {
  return `${cfg.data}/rendered/mounts`;
}

export function mountsText(cfg: Cluster, units: Unit[], folders: PoolFolder[]): string {
  const lines = units.map((u) => `image\t${u.image}\t${u.mount}`);
  if (cfg.storage.mode === 'shared' && cfg.storage.pool_size)
    for (const f of folders.filter((x) => x.path)) lines.push(`bind\t${f.sub}\t${f.path}`);
  return lines.map((l) => `${l}\n`).join('');
}

export function dropInPath(systemd: string, unit: string, f: PoolFolder): string {
  return `${systemd}/${unit}.d/20-pool-${f.name}.conf`;
}

// A unit that uses the folder never starts on the empty folder under the bind: it waits for agentlab-disks at boot.
export function dropInText(f: PoolFolder): string {
  return (
    "# agentlab: a folder it uses lives in the agents' pool, bound at boot by agentlab-disks; written by agentctl apply.\n" +
    '[Unit]\n' +
    'After=agentlab-disks.service\n' +
    `RequiresMountsFor=${f.path}\n` +
    '\n' +
    '[Service]\n' +
    `ExecStartPre=/usr/bin/mountpoint -q ${f.path}\n`
  );
}

// Entries (all kinds) and bytes (regular files') in the output of `find -printf '%y %s\n'`.
export function tallyOf(out: string): { entries: number; bytes: number } {
  const lines = out.split('\n').filter(Boolean);
  const bytes = lines.filter((l) => l.startsWith('f ')).reduce((n, l) => n + Number(l.slice(2)), 0);
  return { entries: lines.length, bytes };
}
