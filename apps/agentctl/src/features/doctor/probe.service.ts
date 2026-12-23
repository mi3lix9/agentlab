// What doctor reads from the host (units, files, sockets, the disk budget); a test replaces what it needs.
import type { Budget } from '@agentlab/core/storage';
import { publicCluster } from '@agentlab/platform/cluster';
import { readDirectory, readExposure, type Directory, type ExposedBy } from '@agentlab/platform/netbird';
import { freshStored, measure, placesOf } from '@agentlab/platform/storage/measure';
import { Context, Effect, Layer } from 'effect';
import { accessSync, readFileSync, statSync, constants } from 'node:fs';
import { release } from 'node:os';
import { dirname } from 'node:path';
import * as config from '@/core/config.ts';
import type { Cluster } from '@/core/config.ts';
import { Util, type UtilApi } from '@/core/util.ts';
import { SafeguardsWslhostService, type SafeguardsWslhost } from '@/features/safeguards/index.ts';
import { StorageDisksService, type StorageDisks } from '@/features/storage/index.ts';
import { SYSBOX_DROPIN, WINDOWS_NETBIRD, WINDOWS_TAILSCALE } from './utils/constants.ts';
import type { Fails } from '@/core/utils/calling.ts';
import { measuring } from '@/core/utils/measuring.ts';

// A filesystem: its device, and bytes used and free as df counts them.
export interface Filesystem {
  dev: number;
  used: number;
  avail: number;
}

export interface DoctorProbe {
  readonly oldSysboxDropin: string; // the drop-in an earlier agentlab left for sysbox-mgr
  readonly release: Effect.Effect<string>; // the kernel's release
  readonly osRelease: Effect.Effect<string | undefined>; // /etc/os-release, or undefined
  readonly memTotal: Effect.Effect<number>; // the host's RAM in bytes
  readonly isWsl: Effect.Effect<boolean>; // whether this host is WSL
  readonly budget: (cfg: Cluster) => Effect.Effect<Budget>; // the disk budget, measured now
  readonly dockerRoot: Effect.Effect<string, Fails>; // Docker's data folder, '' when Docker doesn't say
  readonly filesystem: (path: string) => Effect.Effect<Filesystem | null>; // the filesystem a path is on
  readonly active: (unit: string) => Effect.Effect<boolean, Fails>; // whether a systemd unit is active
  // a unit's property ('' unit: the service manager's own), '' when systemctl can't say
  readonly show: (unit: string, prop: string) => Effect.Effect<string, Fails>;
  readonly read: (path: string) => Effect.Effect<string | undefined>; // a file's text, undefined when unreadable
  readonly listening: (port: number, hostname?: string) => Effect.Effect<boolean>; // whether a port answers
  readonly fetchOk: (url: string, headers: Record<string, string>) => Effect.Effect<boolean>; // a GET under 400
  readonly can: (path: string, mode: number) => Effect.Effect<boolean>; // access(2)
  // whether a root-only file exists, or null when this user can't look (a 0700 secrets folder)
  readonly privateFile: (path: string) => Effect.Effect<boolean | null>;
  // the tailscale command: Linux's own, or on WSL the Windows one; null when there is none
  readonly tailscaleCli: Effect.Effect<string | null>;
  // the netbird command: Linux's own, or on WSL the Windows one; null when there is none
  readonly netbirdCli: Effect.Effect<string | null>;
  // every NetBird peer and user, read with the token; the failure is why it could not be read
  readonly netbirdDirectory: (url: string, token: string) => Effect.Effect<Directory, string>;
  // the access policies that expose a peer in these groups widely
  readonly netbirdExposure: (url: string, token: string, groups: string[]) => Effect.Effect<ExposedBy[], string>;
}

export class DoctorProbeService extends Context.Service<DoctorProbeService, DoctorProbe>()(
  'agentlab/doctor/DoctorProbeService',
) {
  static make(util: UtilApi, wslhost: SafeguardsWslhost, disks: StorageDisks): DoctorProbe {
    const can = (path: string, mode: number): Effect.Effect<boolean> =>
      Effect.sync(() => {
        try {
          accessSync(path, mode);
          return true;
        } catch {
          return false;
        }
      });

    return {
      oldSysboxDropin: SYSBOX_DROPIN,
      release: Effect.sync(() => release()),
      osRelease: util.readText('/etc/os-release'),
      memTotal: Effect.sync(() => config.ramBytes()),
      isWsl: wslhost.isWsl,
      budget: (cfg) =>
        Effect.map(disks.stored(cfg), ([stored, at]) =>
          measure(placesOf(publicCluster(cfg)), measuring(util), undefined, freshStored(stored, at * 1000)),
        ),
      dockerRoot: Effect.gen(function* rooting() {
        const [rc, out] = yield* util.run(['docker', 'info', '-f', '{{.DockerRootDir}}'], {
          check: false,
          timeout: 20,
        });
        return rc ? '' : out.trim();
      }),
      filesystem: (path) =>
        Effect.gen(function* looking() {
          const fs = (yield* util.isDir(path)) ? yield* disks.usage(path) : null;
          return fs ? { dev: statSync(path).dev, used: fs.used, avail: fs.avail } : null;
        }),
      active: (unit) =>
        Effect.map(util.run(['systemctl', 'is-active', unit], { check: false }), ([, out]) => out.trim() === 'active'),
      show: (unit, prop) =>
        Effect.map(
          util.run(['systemctl', 'show', ...(unit ? [unit] : []), '-p', prop, '--value'], { check: false }),
          ([rc, out]) => (rc ? '' : out.trim()),
        ),
      read: (path) =>
        Effect.sync(() => {
          try {
            return readFileSync(path, 'utf8');
          } catch {
            return undefined;
          }
        }),
      listening: (port, hostname = '127.0.0.1') =>
        Effect.promise(async () => {
          try {
            const s = await Promise.race([
              Bun.connect({ hostname, port, socket: { data() {} } }),
              Bun.sleep(2000).then(() => null),
            ]);
            s?.end();
            return s !== null;
          } catch {
            return false;
          }
        }),
      fetchOk: (url, headers) =>
        Effect.promise(async () => {
          try {
            const r = await fetch(url, { headers, signal: AbortSignal.timeout(5000), redirect: 'manual' });
            return r.status < 400;
          } catch {
            return false;
          }
        }),
      can,
      privateFile: (path) =>
        Effect.gen(function* checking() {
          if (!path) return false;
          if ((yield* util.isRoot) || (yield* can(dirname(path) || '/', constants.X_OK)))
            return yield* util.isFile(path);
          return null;
        }),
      tailscaleCli: Effect.gen(function* finding() {
        if (yield* util.which('tailscale')) return 'tailscale';
        if ((yield* wslhost.isWsl) && (yield* can(WINDOWS_TAILSCALE, constants.X_OK))) return WINDOWS_TAILSCALE;
        return null;
      }),
      netbirdCli: Effect.gen(function* finding() {
        if (yield* util.which('netbird')) return 'netbird';
        if ((yield* wslhost.isWsl) && (yield* can(WINDOWS_NETBIRD, constants.X_OK))) return WINDOWS_NETBIRD;
        return null;
      }),
      netbirdDirectory: (url, token) =>
        Effect.tryPromise({
          try: () => readDirectory(url, token),
          catch: (error) => (error instanceof Error ? error.message : 'the NetBird API could not be read'),
        }),
      netbirdExposure: (url, token, groups) =>
        Effect.tryPromise({
          try: () => readExposure(url, token, groups),
          catch: (error) => (error instanceof Error ? error.message : 'the NetBird policies could not be read'),
        }),
    };
  }

  static layer: Layer.Layer<DoctorProbeService, never, Util | SafeguardsWslhostService | StorageDisksService> =
    Layer.effect(
      DoctorProbeService,
      Effect.gen(function* made() {
        return DoctorProbeService.of(
          DoctorProbeService.make(yield* Util, yield* SafeguardsWslhostService, yield* StorageDisksService),
        );
      }),
    );
}
