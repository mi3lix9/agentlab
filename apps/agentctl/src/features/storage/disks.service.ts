// The disks agentlab keeps: what is on them and what they hold, and the plain operations on them (format, grow, mount,
// unmount) that the shrink, the ensure and the conversion are built from. A disk's filesystem ([storage] filesystem) is
// btrfs, compressed (zstd) and grown or shrunk live; an image still on ext4 grows live but shrinks offline.
import type { Budget } from '@agentlab/core/storage';
import { SafeFolder } from '@agentlab/platform/files/safe';
import { Context, Effect, Layer } from 'effect';
import {
  closeSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statfsSync,
  statSync,
} from 'node:fs';
import { basename, dirname } from 'node:path';
import type { AgentCfg, Cluster } from '@/core/config.ts';
import { Failed, Util, type Plan, type UtilApi } from '@/core/util.ts';
import { AgentsFolderService, type AgentsFolder } from '@/features/agents/index.ts';
import { StacksDeployService } from '@/features/stacks/index.ts';
import type { Fails } from '@/core/utils/calling.ts';
import type { Deploy } from './utils/deploy.ts';
import {
  budgetOf,
  duBytes,
  fstabBtrfs,
  fuserPids,
  heldBy,
  label,
  majmin,
  mountFsAt,
  mountOptions,
  mountTargets,
  STOP_WAIT_S,
  storedOf,
  unitsOf,
  usesHostSize,
  type Filesystem,
  type Unit,
  type Usage,
} from './utils/disks.ts';

export interface StorageDisks {
  // size of the filesystem the disk images live on
  hostBytes(cfg: Cluster): Effect.Effect<number>;
  // {size, used, avail} bytes of the filesystem holding path (null when the path is missing)
  usage(path: string): Effect.Effect<Usage | null>;
  // the images to keep mounted; [] for a plain shared folder
  units(cfg: Cluster): Effect.Effect<Unit[], Fails>;
  loopDevice(img: string): Effect.Effect<string | null, Fails>;
  // the image's filesystem: 'btrfs', 'ext4', or '' for none
  fsType(img: string): Effect.Effect<string, Fails>;
  // the options its filesystem is mounted with
  mountOptions(img: string): Effect.Effect<string, Fails>;
  mountedFrom(mnt: string): Effect.Effect<string, Fails>;
  // the file `path` cut or grown to `size` bytes (made first when `create`)
  truncate(path: string, size: number, create?: boolean): Effect.Effect<void>;
  create(img: string, size: number, name: string, filesystem: Filesystem): Effect.Effect<void, Fails>;
  // a larger image, its filesystem grown into it: live when mounted (a btrfs image not mounted grows when it is)
  grow(img: string, mnt: string, size: number): Effect.Effect<void, Fails>;
  mount(img: string, mnt: string): Effect.Effect<void, Fails>;
  waitStopped(cfg: Cluster, stacks: string[]): Effect.Effect<void, Fails>;
  // running containers that mount the disk (or a folder on it) besides the stacks a shrink stops: the hub mounts every
  // person's disk, so while it runs the disk can't be unmounted
  holders(mnt: string): Effect.Effect<string[], Fails>;
  // the disk unmounted everywhere, and proven so before anything works on it offline: mounts other namespaces kept
  // (systemd's services) are unmounted there too, and the loop device, which detaches with the last mount, must be gone
  unmount(mnt: string, img: string): Effect.Effect<void, Fails>;
  // [pid, mount point] of each mount of the device `majmin` in another mount namespace, one process per namespace,
  // deepest mount points first (bind mounts of folders on it too)
  mountedElsewhere(majmin: string, proc?: string): Effect.Effect<[string, string][]>;
  // `pid` as someone can recognise it: its command line and container, or this very agentctl
  processOf(pid: number): Effect.Effect<string, Fails>;
  // a host that mounts the image from fstab mounts it as btrfs now, compressed, with no boot-time fsck
  fstabBtrfs(img: string, path?: string): Effect.Effect<void>;
  // the agent's folder (its parents root's) or `sub` in it, owned by the agent; never made through a link in its files
  ownedDir(agentPath: string, sub: string): Effect.Effect<void, Fails>;
  // missing parts are made owned by the agent, as Docker would otherwise make them root's
  nocow(base: string, rel: string): Effect.Effect<void, Fails>;
  // `rel` below `base` (an agent's folder) on btrfs, without the no-copy-on-write flag yet (a missing folder is made
  // with it); a link or a file in the way fails with NotAFolder
  wantsNocow(base: string, rel: string): Effect.Effect<boolean, Fails>;
  // the filesystem mounted at path as it is in use ('btrfs', 'ext4'), '' when nothing is
  mountFs(path: string, mounts?: string): Effect.Effect<string>;
  // ({agent: bytes its folder takes on disk}, when measured) from the host watcher's last scan
  stored(cfg: Cluster): Effect.Effect<[Map<string, number>, number]>;
  // the disk budget as the watcher last measured it, null before its first measurement
  budget(cfg: Cluster): Effect.Effect<Budget | null>;
  du(path: string): Effect.Effect<number, Fails>;
  // deletes one agent's folder; a per-person disk stays (the owner's other agents, or a later agent, use it)
  removeAgentFiles(a: AgentCfg, plan: Plan): Effect.Effect<void, Fails>;
}

export class StorageDisksService extends Context.Service<StorageDisksService, StorageDisks>()(
  'agentlab/storage/StorageDisksService',
) {
  // `procDir`: where the processes' mounts are read (a test points it at its own)
  static make(
    util: UtilApi,
    deploy: Deploy,
    procDir = '/proc',
    folders: AgentsFolder = AgentsFolderService.make(util),
  ): StorageDisks {
    const existing = (path: string): Effect.Effect<string> =>
      Effect.gen(function* walking() {
        let p = path;
        while (!(yield* util.exists(p))) p = dirname(p);
        return p;
      });

    const asked = (cmd: string[]): Effect.Effect<[number, string], Fails> => util.run(cmd, { check: false });

    const hostBytes = (cfg: Cluster): Effect.Effect<number> =>
      Effect.flatMap(existing(`${cfg.data}/disks`), (path) =>
        Effect.sync(() => {
          const s = statfsSync(path);
          return s.blocks * s.bsize;
        }),
      );

    const usage = (path: string): Effect.Effect<Usage | null> =>
      Effect.flatMap(util.exists(path), (there) =>
        there
          ? Effect.sync(() => {
              const s = statfsSync(path);
              const size = s.blocks * s.bsize;
              return { size, used: size - s.bfree * s.bsize, avail: s.bavail * s.bsize };
            })
          : Effect.succeed(null),
      );

    const loopDevice = (img: string): Effect.Effect<string | null, Fails> =>
      Effect.map(asked(['losetup', '-j', img]), ([, out]) => (out ? (out.split(':')[0] ?? null) : null));

    const fsType = (img: string): Effect.Effect<string, Fails> =>
      Effect.map(asked(['blkid', '-o', 'value', '-s', 'TYPE', img]), ([rc, out]) => (rc === 0 ? out.trim() : ''));

    const mountOptionsOf = (img: string): Effect.Effect<string, Fails> => Effect.map(fsType(img), mountOptions);

    const truncate = (path: string, size: number, create = false): Effect.Effect<void> =>
      Effect.sync(() => {
        const fd = openSync(path, create ? 'w' : 'r+');
        try {
          ftruncateSync(fd, size);
        } finally {
          closeSync(fd);
        }
      });

    const holders = (mnt: string): Effect.Effect<string[], Fails> =>
      Effect.gen(function* holding() {
        const [rc, ids] = yield* asked(['docker', 'ps', '-q']);
        const list = ids.split(/\s+/).filter(Boolean);
        if (rc || !list.length) return [];
        const [rc2, out] = yield* asked([
          'docker',
          'inspect',
          '-f',
          '{{.Id}} {{range .Mounts}}{{.Source}}|{{end}}',
          ...list,
        ]);
        return rc2 ? [] : heldBy(out, mnt);
      });

    const device = (path: string): Effect.Effect<string> => Effect.sync(() => majmin(statSync(path).dev));

    const mountedElsewhere = (want: string, proc = procDir): Effect.Effect<[string, string][]> =>
      Effect.sync(() => {
        const seen = new Set<string>();
        const out: [string, string][] = [];
        const pids = readdirSync(proc)
          .filter((p) => /^\d+$/.test(p))
          .sort((a, b) => Number(a) - Number(b));
        for (const pid of pids) {
          let ns: string;
          let info: string[];
          try {
            ns = readlinkSync(`${proc}/${pid}/ns/mnt`);
            info = readFileSync(`${proc}/${pid}/mountinfo`, 'utf8').split('\n');
          } catch {
            continue;
          }
          if (seen.has(ns)) continue;
          seen.add(ns);
          out.push(...mountTargets(info, want).map((t): [string, string] => [pid, t]));
        }
        return out;
      });

    const processOf = (pid: number): Effect.Effect<string, Fails> =>
      Effect.gen(function* naming() {
        if (pid === process.pid) return `${pid} (this agentctl)`;
        const read = yield* Effect.sync(() => {
          try {
            return {
              cmd: readFileSync(`/proc/${pid}/cmdline`).toString('utf8').replaceAll('\0', ' ').trim().slice(0, 120),
              ids: readFileSync(`/proc/${pid}/cgroup`, 'utf8').match(/[0-9a-f]{64}/g) ?? [],
            };
          } catch {
            return undefined;
          }
        });
        if (read === undefined) return `${pid} (gone)`;
        let where = '';
        const last = read.ids.at(-1);
        if (last) {
          const [, name] = yield* asked(['docker', 'inspect', '-f', '{{.Name}}', last]);
          where = ` in container ${name.trim().replace(/^\/+/, '') || last.slice(0, 12)}`;
        }
        return `${pid} ${read.cmd}${where}`;
      });

    // what keeps a disk busy: mounts inside it, and the processes with files on it
    const whoHolds = (mnt: string): Effect.Effect<string, Fails> =>
      Effect.gen(function* holding() {
        const [, mounts] = yield* asked(['findmnt', '-rn', '-o', 'TARGET']);
        const inside = mounts.split(/\s+/).filter((m) => m.startsWith(`${mnt}/`));
        if (!(yield* util.which('fuser')))
          yield* util.run(['apt-get', 'install', '-y', '-q', 'psmisc'], { check: false, timeout: 180 });
        const [rc, who] = yield* asked(['fuser', '-m', mnt]);
        let procs: string;
        if (rc === 127) {
          procs = 'unknown (fuser could not be installed)';
        } else {
          const named: string[] = [];
          for (const pid of fuserPids(who)) named.push(yield* processOf(pid));
          procs = named.join('; ') || 'none';
        }
        return `mounts inside it: ${inside.join(', ') || 'none'}; processes using it: ${procs.slice(-600)}`;
      });

    const unmount = (mnt: string, img: string): Effect.Effect<void, Fails> =>
      Effect.gen(function* unmounting() {
        const want = yield* device(mnt);
        const [rc, out] = yield* asked(['umount', mnt]);
        if (rc) return yield* new Failed(`umount ${mnt} failed (${rc}): ${out.slice(-200)}; ${yield* whoHolds(mnt)}`);
        for (const [pid, target] of yield* mountedElsewhere(want))
          yield* asked(['nsenter', '-t', pid, '-m', 'umount', target]);
        for (let i = 0; i < 20; i++) {
          if (!(yield* loopDevice(img))) return;
          yield* util.sleep(0.5);
        }
        const left = (yield* mountedElsewhere(want)).map(([p, t]) => `${t} (pid ${p})`).join(', ');
        return yield* new Failed(
          `${img} is still in use after unmounting it: ${left || 'its loop device stays attached'}`,
        );
      });

    return {
      hostBytes,
      usage,
      units: (cfg) =>
        Effect.gen(function* listing() {
          const total = usesHostSize(cfg) ? yield* hostBytes(cfg) : 0;
          return yield* Effect.try({ try: () => unitsOf(cfg, total), catch: (error) => error as Failed });
        }),
      loopDevice,
      fsType,
      mountOptions: mountOptionsOf,
      mountedFrom: (mnt) => Effect.map(asked(['findmnt', '-n', '-o', 'SOURCE', mnt]), ([, out]) => out.trim()),
      truncate,
      create: (img, size, name, filesystem) =>
        Effect.gen(function* creating() {
          yield* Effect.sync(() => {
            mkdirSync(dirname(img), { recursive: true });
          });
          if ((yield* util.exists(img)) && Boolean(yield* fsType(img)))
            return yield* new Failed(`${img} already holds a filesystem; refusing to format it`);
          yield* truncate(img, size, true);
          if (filesystem === 'btrfs') yield* util.run(['mkfs.btrfs', '-q', '-L', label(name), img]);
          else yield* util.run(['mkfs.ext4', '-q', '-m', '0', '-L', label(name), img]);
        }),
      grow: (img, mnt, size) =>
        Effect.gen(function* growing() {
          const btrfs = (yield* fsType(img)) === 'btrfs';
          yield* truncate(img, size);
          const dev = (yield* util.isMount(mnt)) ? yield* loopDevice(img) : null;
          if (dev) {
            yield* util.run(['losetup', '-c', dev]);
            yield* util.run(btrfs ? ['btrfs', 'filesystem', 'resize', 'max', mnt] : ['resize2fs', dev]);
          } else if (!btrfs) {
            yield* asked(['e2fsck', '-f', '-p', img]);
            yield* util.run(['resize2fs', img]);
          }
        }),
      mount: (img, mnt) =>
        Effect.gen(function* mounting() {
          const there = yield* Effect.sync(() => {
            mkdirSync(mnt, { recursive: true });
            return readdirSync(mnt).length;
          });
          if (there)
            return yield* new Failed(
              `${mnt} is not empty but its disk is not mounted there; move its contents aside first`,
            );
          if ((yield* fsType(img)) === 'btrfs') yield* asked(['modprobe', 'btrfs']); // a module in WSL's kernel, loaded on first use
          yield* util.run(['mount', '-o', yield* mountOptionsOf(img), img, mnt]);
          if ((yield* fsType(img)) === 'btrfs') yield* util.run(['btrfs', 'filesystem', 'resize', 'max', mnt]); // takes up an image grown unmounted
        }),
      waitStopped: (cfg, stacks) =>
        Effect.gen(function* waiting() {
          for (let i = 0; i < Math.floor(STOP_WAIT_S / 3); i++) {
            let running = false;
            for (const s of stacks) {
              if ((yield* deploy.stackContainers(cfg, s)).some((c) => c.state === 'running')) {
                running = true;
                break;
              }
            }
            if (!running) return;
            yield* util.sleep(3);
          }
          return yield* new Failed(`${stacks.join(', ')} did not stop within ${STOP_WAIT_S} s`);
        }),
      holders,
      unmount,
      mountedElsewhere,
      processOf,
      fstabBtrfs: (img, path = '/etc/fstab') =>
        Effect.gen(function* fstab() {
          const text = yield* util.readText(path);
          if (text === undefined) return;
          const next = fstabBtrfs(text, img);
          if (next !== text) yield* util.writeAtomic(path, next);
        }),
      ownedDir: (agentPath, sub) =>
        folders.refused(
          Effect.gen(function* owning() {
            if (!sub) {
              yield* Effect.sync(() => {
                mkdirSync(dirname(agentPath), { recursive: true });
              });
            }
            const dir = yield* sub ? folders.dir(agentPath, sub) : folders.dir(dirname(agentPath), basename(agentPath));
            yield* Effect.sync(() => {
              dir.close();
            });
          }),
        ),
      nocow: (base, rel) =>
        Effect.acquireUseRelease(
          folders.dir(base, rel),
          (dir) => util.run(['chattr', '+C', '.'], { cwd: dir.proc }).pipe(Effect.asVoid),
          (dir) =>
            Effect.sync(() => {
              dir.close();
            }),
        ),
      wantsNocow: (base, rel) =>
        Effect.gen(function* wanting() {
          const dir = yield* Effect.try({ try: () => new SafeFolder(base, rel), catch: (error) => error }).pipe(
            Effect.catch((error) =>
              (error as NodeJS.ErrnoException).code === 'ENOENT'
                ? Effect.succeed(undefined)
                : Effect.flatMap(folders.notAFolder(base, rel, error), (found) =>
                    found instanceof Failed ? Effect.fail(found) : Effect.die(found),
                  ),
            ),
          );
          if (dir === undefined) {
            // not there yet: the filesystem of the agent's folder, or of what will hold it, which no agent can relink
            const [, out] = yield* asked(['stat', '-f', '-c', '%T', yield* existing(base)]);
            return out.trim() === 'btrfs';
          }
          return yield* Effect.gen(function* attributes() {
            // `stat` and `lsattr` run in the open folder, so no path the agent can relink is resolved
            const [, fs] = yield* util.run(['stat', '-f', '-c', '%T', '.'], { check: false, cwd: dir.proc });
            if (fs.trim() !== 'btrfs') return false;
            const [rc, out] = yield* util.run(['lsattr', '-d', '.'], { check: false, cwd: dir.proc });
            return !rc && !(out.split(' ')[0] ?? '').includes('C');
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                dir.close();
              }),
            ),
          );
        }),
      mountFs: (path, mounts = '/proc/self/mounts') =>
        Effect.map(util.readText(mounts), (text) => mountFsAt(text ?? '', path)),
      stored: (cfg) => Effect.map(util.loadObject(`${cfg.data}/hub/watch/usage.json`), storedOf),
      budget: (cfg) => Effect.map(util.loadObject(`${cfg.data}/hub/watch/usage.json`), budgetOf),
      du: (path) => Effect.map(asked(['du', '-sxb', path]), ([, out]) => duBytes(out)),
      removeAgentFiles: (a, plan) =>
        Effect.gen(function* removing() {
          if (yield* util.isDir(a.path))
            yield* plan.change(
              `delete ${a.path}`,
              null,
              Effect.sync(() => {
                rmSync(a.path, { recursive: true, force: true });
              }),
            );
        }),
    };
  }

  static layer: Layer.Layer<StorageDisksService, never, Util | StacksDeployService | AgentsFolderService> =
    Layer.effect(
      StorageDisksService,
      Effect.gen(function* made() {
        return StorageDisksService.of(
          StorageDisksService.make(yield* Util, yield* StacksDeployService, '/proc', yield* AgentsFolderService),
        );
      }),
    );
}
