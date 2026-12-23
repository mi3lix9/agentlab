// The disk checks: the shared folder and each disk, room on the filesystems, the budget, volumes and nightly backups.
import { GIB, gigabytes } from '@agentlab/core/size-rules';
import { BLOCK_AT, gb, levelOf, overCap } from '@agentlab/core/storage';
import { du } from '@agentlab/platform/storage/measure';
import { Context, Effect, Layer } from 'effect';
import { readdirSync, statSync } from 'node:fs';
import type { Cluster } from '@/core/config.ts';
import { sizeBytes, Util, type UtilApi } from '@/core/util.ts';
import { backup, BackupsSetsService, type BackupsSets } from '@/features/backups/index.ts';
import type { Checks } from '@/features/stacks/index.ts';
import {
  diskimages,
  StorageConvertService,
  StorageDiskimagesService,
  StorageDisksService,
  type StorageConvert,
  type StorageDiskimages,
  type StorageDisks,
} from '@/features/storage/index.ts';
import { DoctorProbeService, type DoctorProbe } from './probe.service.ts';
import type { Fails } from '@/core/utils/calling.ts';
import { FREE_SPACE } from './utils/constants.ts';
import { budgetFix, daysOld, failing, listedParts, newestDay } from './utils/storage.ts';

export interface DoctorStorage {
  // the shared folder or each disk: mounted, sized as promised, not left over, being converted
  readonly storage: (cfg: Cluster, c: Checks) => Effect.Effect<void, Fails>;
  // every filesystem holding Docker's data, containerd's or agentlab's has room: a warning from 80% used, a failure from
  // 95% (writes start failing)
  readonly room: (cfg: Cluster, c: Checks) => Effect.Effect<void, Fails>;
  // the disk budget measured now, and on WSL the distro's disk: each a warning from 80%, a failure from 95%, and a
  // warning for each part of the pool past its share
  readonly budget: (cfg: Cluster, c: Checks) => Effect.Effect<void>;
  // [volumes]: a source the admin named that isn't there (a disk not mounted) gives its agents an empty folder
  readonly volumes: (cfg: Cluster, c: Checks) => Effect.Effect<void>;
  // nightly backups are on by default; one that hasn't run for two days is a warning
  readonly backups: (cfg: Cluster, c: Checks, today?: Date) => Effect.Effect<void>;
}

export class DoctorStorageService extends Context.Service<DoctorStorageService, DoctorStorage>()(
  'agentlab/doctor/DoctorStorageService',
) {
  static make(
    util: UtilApi,
    probe: DoctorProbe,
    disks: StorageDisks,
    images: StorageDiskimages,
    convert: StorageConvert,
    sets: BackupsSets,
  ): DoctorStorage {
    const allocated = (path: string): number => {
      try {
        return statSync(path).blocks * 512;
      } catch {
        return 0;
      }
    };

    const storage = (cfg: Cluster, c: Checks): Effect.Effect<void, Fails> =>
      Effect.gen(function* storing() {
        const where = (yield* util.isDir(cfg.data)) ? cfg.data : '/';
        const fs = yield* disks.usage(where);
        if (!fs) return;
        const units = yield* disks.units(cfg);
        if (!units.length) {
          c.add(
            'storage',
            true,
            `shared folder ${cfg.data}/agents on the host disk: ` +
              `${gigabytes(fs.used, 0)} of ${gigabytes(fs.size, 0)} GiB used`,
          );
          return;
        }
        const taken = units.reduce((sum, u) => sum + allocated(u.image), 0);
        const promised = units.reduce((sum, u) => sum + sizeBytes(u.size), 0);
        c.add(
          'storage-budget',
          promised - taken <= fs.avail,
          `storage images may grow by ${gigabytes(promised - taken, 0)} GiB; ` +
            `${gigabytes(fs.avail, 0)} GiB free on the host disk`,
          'lower [storage] pool_size / person_size, or free space on the host',
          'warning',
        );
        const listed = new Map((yield* images.listing(cfg)).map((i) => [i.path, i]));
        const [stored] = yield* disks.stored(cfg);
        for (const u of units) {
          const i = listed.get(u.image); // sparse: `ls` shows what it can hold, not what it takes
          const use = (yield* util.isMount(u.mount)) ? yield* disks.usage(u.mount) : null;
          let mine = 0;
          for (const [a, b] of stored) if (u.stacks.includes(`agentlab-agent-${a}`)) mine += b;
          c.add(
            `storage-${u.name}`,
            use !== null,
            `${u.name} disk mounted at ${u.mount}` +
              (use ? `: ${gigabytes(use.used, 1)} of ${gigabytes(use.size, 0)} GiB used` : '') +
              (use && mine ? `, its agents store ${gigabytes(mine, 1)} GiB (last scan)` : '') +
              (i ? ` (image ${diskimages.gib(i.real)} on the host disk)` : ''),
            'agentctl apply',
          );
          const want = sizeBytes(u.size);
          const big = Math.max(use?.size ?? 0, i?.size ?? 0);
          if (use)
            c.add(
              `storage-${u.name}-size`,
              big <= want + GIB,
              `${u.name} disk: filesystem ${gigabytes(use.size, 0)} GiB, image ${gigabytes(i?.size ?? 0, 0)} GiB; ` +
                `its size is ${gigabytes(want, 0)} GiB`,
              'sudo agentctl apply (it resizes the filesystem, then the image; never by hand)',
              'warning',
            );
        }
        for (const i of yield* images.orphans(cfg)) {
          c.add(
            `storage-unused-${i.person}`,
            false,
            `${i.path}: not used by any agent (${diskimages.gib(i.real)} on disk, last changed ${diskimages.day(i.changed)})`,
            `archive or remove it (${diskimages.removeCommand(i.person)} [--archive]); agentlab never deletes a disk itself`,
            'warning',
          );
        }
        for (const [disk, [moving, text]] of yield* convert.lines(cfg)) {
          const fix = text.includes('Waiting for') ? 'sudo agentctl update' : 'sudo agentctl apply';
          c.add(`convert-${disk}`, moving, `${disk} disk: ${text}`, fix, 'warning');
        }
      });

    const room = (cfg: Cluster, c: Checks): Effect.Effect<void, Fails> =>
      Effect.gen(function* rooming() {
        const on = new Map<number, { paths: string[]; used: number; avail: number }>();
        for (const path of [yield* probe.dockerRoot, '/var/lib/containerd', cfg.data]) {
          const fs = path ? yield* probe.filesystem(path) : null;
          if (!fs) continue;
          const seen = on.get(fs.dev);
          if (seen) seen.paths.push(path);
          else on.set(fs.dev, { paths: [path], used: fs.used, avail: fs.avail });
        }
        for (const { paths, used, avail } of on.values()) {
          const level = levelOf(used, used + avail);
          const pct = used + avail ? Math.round((100 * used) / (used + avail)) : 0;
          c.add(
            `room-${paths[0] ?? ''}`,
            level === 'ok',
            `disk room for ${paths.join(', ')}: ${gb(used)} used, ${gb(avail)} free (${String(pct)}%)`,
            (level === 'block' ? `past ${String(BLOCK_AT)}% writes start failing: ` : '') +
              `free space (sudo agentctl storage clean) or give it a bigger disk` +
              ((yield* probe.isWsl) ? ' (on WSL [storage] budget + [wsl] disk_headroom sizes it)' : ''),
            level === 'block' ? 'error' : 'warning',
          );
        }
      });

    const budget = (cfg: Cluster, c: Checks): Effect.Effect<void> =>
      Effect.gen(function* budgeting() {
        if (!(yield* util.isRoot)) {
          c.sudo('budget', "the disk budget (the agents' pool and what is in it, Docker's images)");
          return;
        }
        const b = yield* probe.budget(cfg);
        c.add(
          'budget',
          b.pool === 'ok',
          `disk budget (the agents' pool): ${gb(b.used)} of ${gb(b.budget)} (${b.pct}%): ${listedParts(b, true)}; ` +
            `also ${listedParts(b, false)}`,
          budgetFix(b.pool),
          failing(b.pool),
        );
        if (b.wsl)
          c.add(
            'budget-wsl',
            b.wsl.level === 'ok',
            `WSL disk: ${gb(b.wsl.free)} free of ${gb(b.wsl.size)} (${b.wsl.pct}% full)`,
            budgetFix(b.wsl.level),
            failing(b.wsl.level),
          );
        for (const p of overCap(b)) {
          c.add(
            `budget-${p.key}`,
            false,
            `${p.label}: ${gb(p.bytes)}, past its share of ${gb(p.cap)}`,
            FREE_SPACE,
            'warning',
          );
        }
      });

    const volumes = (cfg: Cluster, c: Checks): Effect.Effect<void> =>
      Effect.gen(function* mounting() {
        for (const v of cfg.volumes) {
          if (v.default_source) continue;
          c.add(
            `volume-${v.name}`,
            yield* util.isDir(v.source),
            `volume ${v.name}: ${v.source}`,
            `mount or create ${v.source}`,
          );
        }
      });

    const backups = (cfg: Cluster, c: Checks, today: Date = new Date()): Effect.Effect<void> =>
      Effect.gen(function* backing() {
        if (!cfg.backups.enabled) {
          c.add(
            'backups',
            true,
            'nightly backups are off ([backups] enabled = false); `agentctl backup run` still works',
          );
          return;
        }
        const folder = backup.root(cfg);
        const newest = newestDay((yield* util.isDir(folder)) ? readdirSync(folder) : []);
        c.add(
          'backups',
          daysOld(newest, today) < 2,
          newest ? `newest backup ${newest} (nightly at ${cfg.backups.time})` : `no backup in ${folder} yet`,
          "look at the host queue's backup job on the hub (Jobs), or run `agentctl backup run`",
          'warning',
        );
        if (cfg.backups.recipient) {
          const have = (yield* util.which('age')) !== null;
          c.add(
            'backups-age',
            have,
            have
              ? 'nightly backups are encrypted ([backups] recipient)'
              : 'age is not installed: nightly backups are set to be encrypted and fail without it',
            'apt install age, or run `agentctl install`',
            'warning',
          );
        }
        if (!(yield* util.isRoot)) return; // the sets are root's alone
        const sizes = yield* sets.setSizes(cfg);
        const cap = backup.backupsCap(cfg);
        const used = yield* Effect.sync(() => du(folder)); // the whole folder: anything else kept there counts too
        const tooBig = backup.newestTooBig({ newest: sizes.at(-1)?.[1] ?? 0, cap });
        c.add(
          'backups-size',
          used <= cap,
          tooBig ||
            `backups take ${gb(used)} of their ${gb(cap)} cap (${sizes.length} ${sizes.length === 1 ? 'set' : 'sets'})`,
          tooBig
            ? 'raise [storage] budget'
            : sizes.length > 1
              ? 'the next backup run removes the oldest sets until they fit'
              : `move what else is in ${folder} elsewhere: only the nightly sets are rotated`,
          'warning',
        );
      });

    return { storage, room, budget, volumes, backups };
  }

  static layer: Layer.Layer<
    DoctorStorageService,
    never,
    | Util
    | DoctorProbeService
    | StorageDisksService
    | StorageDiskimagesService
    | StorageConvertService
    | BackupsSetsService
  > = Layer.effect(
    DoctorStorageService,
    Effect.gen(function* made() {
      return DoctorStorageService.of(
        DoctorStorageService.make(
          yield* Util,
          yield* DoctorProbeService,
          yield* StorageDisksService,
          yield* StorageDiskimagesService,
          yield* StorageConvertService,
          yield* BackupsSetsService,
        ),
      );
    }),
  );
}
