// Agent storage ([storage] mode): a shared folder or pool image, or one sparse image per person, kept at the size the
// config asks for. What the disks are, and what is read off them: the services (disks, shrink, ensure) act on them.
import { gigabytes, GIB } from '@agentlab/core/size-rules';
import { Budget } from '@agentlab/core/storage';
import { person, type AgentCfg, type Cluster } from '@/core/config.ts';
import { Failed, isObject, sizeBytes, type Json } from '@/core/util.ts';

export const SUBDIRS = ['home', 'workspace', 'linuxbrew'];
export const HEADROOM = 1.1; // a disk shrinks only to where its data leaves this much room
export const STOP_WAIT_S = 180; // Coolify stops a service asynchronously
export const MOUNT_OPTIONS = { ext4: 'loop,noatime', btrfs: 'loop,noatime,compress=zstd:1' } as const;
export type Filesystem = keyof typeof MOUNT_OPTIONS;
// An agent's busy databases (T3's SQLite, its Docker's volumes): copy-on-write would fragment them with every write.
export const NOCOW = ['home/.t3/userdata', 'home/.local/share/docker'];

// One disk image to keep mounted, and the stacks whose containers use it.
export interface Unit {
  name: string;
  image: string;
  mount: string;
  size: string;
  stacks: string[];
}

export interface Usage {
  size: number;
  used: number;
  avail: number;
}

// resize2fs's record of every block a shrink overwrote: while it exists, the shrink may not have finished.
export function undoFile(img: string): string {
  return `${img}.shrink-undo`;
}

export function reserveBytes(cfg: Cluster, total: number): number {
  const r = cfg.storage.host_reserve || '15%';
  return r.endsWith('%') ? Math.floor((total * Number(r.slice(0, -1))) / 100) : sizeBytes(r);
}

// person_size "auto": the host disk (`total` bytes) minus its reserve and the fixed person_sizes, split evenly (whole
// GiB).
export function autoSize(cfg: Cluster, owners: Set<string>, total: number): string {
  const fixed = cfg.person_sizes;
  const rest =
    total -
    reserveBytes(cfg, total) -
    [...owners].filter((o) => o in fixed).reduce((sum, o) => sum + sizeBytes(fixed[o]), 0);
  const count = Math.max(1, [...owners].filter((o) => !(o in fixed)).length);
  const share = Math.floor(Math.floor(rest / count) / GIB);
  if (share < 1) {
    throw new Failed('[storage] person_size "auto": nothing is left for people after host_reserve and person_sizes');
  }
  return `${share}g`;
}

// The shared pool's size: the storage budget, whole (pool_size only turns the pool image on).
export function poolSize(cfg: Cluster): string {
  return `${Math.floor(sizeBytes(cfg.storage.budget) / GIB)}g`;
}

// Whether the disks' sizes depend on the size of the host's disk.
export function usesHostSize(cfg: Cluster): boolean {
  return cfg.storage.mode !== 'shared' && cfg.storage.person_size === 'auto';
}

// The stacks whose containers mount these agents' folders: the agents and their companions.
function stacksOf(cfg: Cluster, agents: AgentCfg[]): string[] {
  const ids = new Set(agents.map((a) => a.id));
  return [
    ...[...ids].sort().map((i) => `agentlab-agent-${i}`),
    ...cfg.companions.filter((c) => ids.has(c.agent)).map((c) => `agentlab-companion-${c.name}`),
  ];
}

// The images to keep mounted; [] for a plain shared folder. `hostBytes`: the size of the host's disk, read when the
// sizes depend on it (usesHostSize).
export function unitsOf(cfg: Cluster, hostBytes: number): Unit[] {
  const { storage: st, data } = cfg;
  if (st.mode === 'shared') {
    if (!st.pool_size) return [];
    return [
      {
        name: 'pool',
        image: st.pool_image,
        mount: `${data}/agents`,
        size: poolSize(cfg),
        stacks: stacksOf(cfg, cfg.agents),
      },
    ];
  }
  const sizes = cfg.person_sizes;
  const owners = new Map(cfg.agents.map((a) => [person(a.owner), a.owner]));
  const def = st.person_size === 'auto' ? autoSize(cfg, new Set(owners.values()), hostBytes) : st.person_size;
  const out = new Map<string, Unit>();
  for (const a of cfg.agents) {
    const slug = person(a.owner);
    out.set(slug, {
      name: slug,
      image: `${data}/disks/${slug}.img`,
      mount: `${data}/people/${slug}`,
      size: sizes[owners.get(slug) ?? ''] ?? def,
      stacks: stacksOf(
        cfg,
        cfg.agents.filter((b) => person(b.owner) === slug),
      ),
    });
  }
  return [...out.values()];
}

export function label(name: string): string {
  return `al-${name}`.slice(0, 16); // ext4 labels hold 16 bytes (btrfs more: the same label either way)
}

export function mountOptions(fs: string): string {
  return fs === 'btrfs' || fs === 'ext4' ? MOUNT_OPTIONS[fs] : MOUNT_OPTIONS.ext4;
}

export function gib0(n: number): string {
  return gigabytes(n, 0);
}

// A host that mounts the image from fstab mounts it as btrfs now, compressed, with no boot-time fsck: the fstab text
// with the image's ext4 line changed.
export function fstabBtrfs(text: string, img: string): string {
  const lines = text.split(/(?<=\n)/).filter((l) => l !== '');
  return lines
    .map((line) => {
      const cols = line.split(/\s+/).filter(Boolean);
      if (cols.length >= 4 && !line.trimStart().startsWith('#') && cols[0] === img && cols[2] === 'ext4') {
        const opts = [...(cols[3] ?? '').split(',').filter((o) => !o.startsWith('compress')), 'compress=zstd:1'];
        return `${cols[0]}  ${cols[1]}  btrfs  ${opts.join(',')}  0  0\n`;
      }
      return line;
    })
    .join('');
}

// The containers (`inspect`: docker inspect's '<id> <source>|<source>|' lines) that mount the disk or a folder on it.
export function heldBy(inspect: string, mnt: string): string[] {
  const held: string[] = [];
  for (const line of inspect.split('\n')) {
    const at = line.indexOf(' ');
    const cid = at < 0 ? line : line.slice(0, at);
    const sources = at < 0 ? '' : line.slice(at + 1);
    if (sources.split('|').some((s) => s === mnt || s.startsWith(`${mnt}/`))) held.push(cid.slice(0, 12));
  }
  return held;
}

// 'major:minor' of a device number, as /proc/<pid>/mountinfo names it.
export function majmin(dev: number): string {
  const major = ((dev >> 8) & 0xfff) | (Math.floor(dev / 2 ** 32) & ~0xfff);
  const minor = (dev & 0xff) | ((dev >> 12) & 0xfff00);
  return `${major}:${minor}`;
}

// The mount points of the device `want` in one process's mountinfo, deepest first (bind mounts of folders on it too).
export function mountTargets(info: string[], want: string): string[] {
  const targets = info
    .map((line) => line.split(/\s+/))
    .filter((cols) => cols.length > 4 && cols[2] === want)
    .map((cols) => cols[4] ?? '');
  targets.sort((a, b) => b.split('/').length - a.split('/').length);
  return targets;
}

// The processes `fuser -m` printed ('/mnt: 12c 34' or '12 34'), as pids.
export function fuserPids(who: string): number[] {
  const after = who.includes(':') ? who.slice(who.indexOf(':') + 1) : who;
  return [...after.matchAll(/\b(\d+)/g)].map((m) => Number(m[1]));
}

// Size of the ext4 filesystem in the image, from dumpe2fs's superblock lines; Failed without them.
export function superblockBytes(out: string, img: string): number {
  const field = new Map<string, string>();
  for (const line of out.split('\n')) {
    const at = line.indexOf(':');
    if (at >= 0) field.set(line.slice(0, at), line.slice(at + 1).trim());
  }
  const count = Number(field.get('Block count'));
  const size = Number(field.get('Block size'));
  if (!Number.isFinite(count) || !Number.isFinite(size) || !field.has('Block count') || !field.has('Block size')) {
    throw new Failed(`no ext4 superblock readable in ${img}: ${out.slice(-300)}`);
  }
  return count * size;
}

// The filesystem mounted at `path` as it is in use ('btrfs', 'ext4'), '' when nothing is: the last mount at a path is
// the one in use.
export function mountFsAt(mounts: string, path: string): string {
  let fs = '';
  for (const line of mounts.split('\n')) {
    const fields = line.split(/\s+/);
    if (fields.length > 2 && fields[1] === path) fs = fields[2] ?? '';
  }
  return fs;
}

// The bytes `du -sxb` printed, 0 for anything else.
export function duBytes(out: string): number {
  const first = out.split(/\s+/)[0] ?? '';
  return /^\d+$/.test(first) ? Number(first) : 0;
}

// ({agent: bytes its folder takes on disk}, when measured) from the host watcher's usage.json, as the hub's Storage
// screen shows them (btrfs: after compression, shared data once); nothing until a scan measured that way.
export function storedOf(usage: Json): [Map<string, number>, number] {
  const scan = usage['scan'];
  if (!isObject(scan) || !scan['stored']) return [new Map<string, number>(), 0];
  const items = Array.isArray(scan['items']) ? (scan['items'] as unknown[]).filter(isObject) : [];
  const out = new Map<string, number>();
  for (const i of items) if (i['path'] === '') out.set(String(i['agent']), Number(i['bytes']));
  return [out, Number(scan['at'] ?? 0)];
}

// The disk budget as the watcher last measured it (usage.json), null before its first measurement.
export function budgetOf(usage: Json): Budget | null {
  const got = Budget.safeParse(usage['budget']);
  return got.success ? got.data : null;
}
