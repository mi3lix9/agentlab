// The checks of the machine itself: OS, kernel, isolation, memory, what the install steps need, Docker, Sysbox, Android.
import { gigabytes } from '@agentlab/core/size-rules';
import { stallFile, stallLine } from '@agentlab/core/stall-rules';
import { Context, Effect, Layer } from 'effect';
import { constants } from 'node:fs';
import * as config from '@/core/config.ts';
import type { Cluster } from '@/core/config.ts';
import { sizeBytes, Util, type UtilApi } from '@/core/util.ts';
import {
  SetupPreflightService,
  SetupReadinessService,
  type SetupPreflight,
  type SetupReadiness,
} from '@/features/setup/index.ts';
import { GPU_DEVICE, render, StacksRenderService, type Checks, type StacksRender } from '@/features/stacks/index.ts';
import { DoctorProbeService, type DoctorProbe } from './probe.service.ts';
import { DoctorStorageService, type DoctorStorage } from './storage.service.ts';
import { DoctorWslService, type DoctorWsl } from './wsl.service.ts';
import type { Fails } from '@/core/utils/calling.ts';
import { atLeast, kernel, osName, osSupported } from './utils/host.ts';

export interface DoctorHost {
  // OS, kernel, isolation, memory and (on WSL) the Windows side, then the storage checks
  readonly hostChecks: (cfg: Cluster, c: Checks) => Effect.Effect<void, Fails>;
  // what the install steps need on this host, and the base packages
  readonly prerequisites: (cfg: Cluster, c: Checks) => Effect.Effect<void, Fails>;
  // the checks setup runs first: names and ports from the host and from a container, the auth backend, daemon.json,
  // Sysbox's version and fuse3
  readonly network: (cfg: Cluster, c: Checks) => Effect.Effect<void, Fails>;
  // Docker and its compose plugin (and Sysbox); false when Docker is not usable, so nothing of the cluster can be checked
  readonly docker: (cfg: Cluster, c: Checks) => Effect.Effect<boolean, Fails>;
  // the Sysbox runtime, and no leftover sysbox-mgr options
  readonly sysbox: (c: Checks) => Effect.Effect<void, Fails>;
  // /dev/kvm and the Android SDK, when [android] is enabled
  readonly android: (cfg: Cluster, c: Checks) => Effect.Effect<void>;
  // the iOS simulator's shared assets and the GPU path agents get, when [ios] is enabled
  readonly ios: (cfg: Cluster, c: Checks) => Effect.Effect<void>;
  // the graphics card WSL offers, when [gpu] is enabled, and the NVIDIA driver of the agents with gpu = true
  readonly gpu: (cfg: Cluster, c: Checks) => Effect.Effect<void, Fails>;
}

export class DoctorHostService extends Context.Service<DoctorHostService, DoctorHost>()(
  'agentlab/doctor/DoctorHostService',
) {
  static make(
    util: UtilApi,
    probe: DoctorProbe,
    wsl: DoctorWsl,
    storage: DoctorStorage,
    preflight: SetupPreflight,
    readiness: SetupReadiness,
    stacksRender: StacksRender,
  ): DoctorHost {
    const hostChecks = (cfg: Cluster, c: Checks): Effect.Effect<void, Fails> =>
      Effect.gen(function* hosting() {
        const [name, distro, version] = osName(yield* probe.osRelease);
        c.add(
          'os',
          osSupported(distro, version),
          `OS: ${name}`,
          'agentlab is built on Ubuntu 24.04 and runs on Ubuntu 22.04 and Debian 12 and 13; others may work',
          'warning',
        );
        // Sysbox needs ID-mapped mounts (Linux 5.12+).
        const release = yield* probe.release;
        const k = kernel(release);
        const usable = atLeast(k, [5, 12]);
        c.add(
          'kernel',
          atLeast(k, [5, 19]) || cfg.isolation !== 'sysbox',
          `kernel ${release}`,
          usable
            ? 'Sysbox works on Linux 5.12+ but runs best on 5.19+: upgrade the kernel'
            : 'Sysbox needs Linux 5.12+ (ID-mapped mounts): upgrade the kernel',
          usable ? 'warning' : 'error',
        );
        const onWsl = yield* probe.isWsl;
        if (cfg.isolation === 'sysbox' && onWsl) {
          c.add(
            'wsl-sysbox',
            false,
            'isolation = "sysbox" on WSL',
            'Sysbox cannot run on WSL: set isolation = "unconfined" (one person only) or use a Linux server',
          );
        }
        if (onWsl && cfg.wsl_autostart) {
          yield* wsl.wslTasks(cfg, c);
          yield* wsl.wslDisk(cfg, c);
        }
        const owners = new Set(cfg.agents.map((a) => a.owner));
        c.add(
          'isolation',
          cfg.isolation === 'sysbox' || owners.size <= 1,
          `isolation = ${cfg.isolation} with ${owners.size} people`,
          'unconfined containers are not a boundary between people: agentctl install (Sysbox), then set ' +
            'isolation = "sysbox"',
          'warning',
        );
        const total = yield* probe.memTotal;
        const want = sizeBytes(cfg.limits.total_memory);
        const reserve = cfg.limits.host_reserve || 'auto';
        c.add(
          'memory',
          total && want <= total - config.reserved(reserve, total),
          `limits.total_memory ${cfg.limits.total_memory} of ${gigabytes(total, 0)} GiB RAM`,
          `leave [limits] host_reserve (${reserve}) to the host: lower total_memory, or set it to "auto"`,
          want > total ? 'error' : 'warning',
        );
        const stalled = stallLine(yield* util.loadObject(stallFile(cfg)), (yield* util.now) * 1000);
        c.add(
          'server-stall',
          !stalled,
          stalled ? stalled.slice(0, stalled.indexOf('. ') + 1) : 'the server is not stalling',
          stalled ? stalled.slice(stalled.indexOf('. ') + 2) : '',
          'warning',
        );
        yield* storage.storage(cfg, c);
      });

    const prerequisites = (cfg: Cluster, c: Checks): Effect.Effect<void, Fails> =>
      Effect.gen(function* preparing() {
        const blocked = yield* preflight.problems(cfg);
        for (const [id, message, fix] of blocked) {
          c.add(id, false, message, fix, id === 'host-packages' && message.includes('empty') ? 'warning' : 'error');
        }
        if (!blocked.length) c.add('host-supported', true, 'this host has what the install steps need');
        const missing = yield* preflight.missingBase();
        c.add(
          'host-base',
          !missing.length,
          missing.length ? `host packages not installed: ${missing.join(', ')}` : 'host packages installed',
          `sudo agentctl update (or apply) installs them; by hand: sudo apt-get install -y ${missing.join(' ')}`,
        );
      });

    // what setup checks first: names and ports from the host and from a container, the auth backend, daemon.json, Sysbox
    // and fuse3 (a test container is run, but nothing is pulled or changed)
    const network = (cfg: Cluster, c: Checks): Effect.Effect<void, Fails> =>
      Effect.gen(function* networking() {
        for (const f of yield* readiness.inspect(cfg)) c.add(f.id, f.ok, f.message, f.fix, f.level);
      });

    const sysbox = (c: Checks): Effect.Effect<void, Fails> =>
      Effect.gen(function* boxing() {
        const [, runtimes] = yield* util.run(['docker', 'info', '--format', '{{json .Runtimes}}'], { check: false });
        c.add(
          'sysbox',
          runtimes.includes('sysbox-runc') && (yield* probe.active('sysbox')),
          'Sysbox runtime',
          'agentctl install (installs Sysbox CE and registers sysbox-runc)',
        );
        c.add(
          'sysbox-dropin',
          !(yield* util.exists(probe.oldSysboxDropin)),
          'no leftover sysbox-mgr options',
          'agentctl install --only sysbox (removes an earlier agentlab drop-in that stops sysbox-mgr from starting)',
        );
      });

    const docker = (cfg: Cluster, c: Checks): Effect.Effect<boolean, Fails> =>
      Effect.gen(function* dockering() {
        const has = (yield* util.which('docker')) !== null;
        const [rc, version]: [number, string] = has
          ? yield* util.run(['docker', 'version', '--format', '{{.Server.Version}}'], { check: false })
          : [1, ''];
        if (rc && has && !(yield* util.isRoot) && version.toLowerCase().includes('permission denied')) {
          c.sudo('docker', 'Docker and everything running in it (this user cannot reach the Docker socket)');
          return false;
        }
        c.add('docker', rc === 0, rc === 0 ? `Docker ${version}` : 'Docker not running', 'agentctl install');
        if (rc) return false;
        c.add(
          'compose',
          (yield* util.run(['docker', 'compose', 'version'], { check: false }))[0] === 0,
          'docker compose plugin',
          'agentctl install',
        );
        if (cfg.isolation === 'sysbox') yield* sysbox(c);
        return true;
      });

    const android = (cfg: Cluster, c: Checks): Effect.Effect<void> =>
      Effect.gen(function* droiding() {
        if (!cfg.android.enabled) return;
        const kvm =
          (yield* util.exists('/dev/kvm')) &&
          (!(yield* util.isRoot) || (yield* probe.can('/dev/kvm', constants.R_OK | constants.W_OK)));
        c.add(
          'kvm',
          kvm,
          '/dev/kvm usable',
          'enable virtualization (VT-x/AMD-V) in the BIOS, then agentctl install; or set [android] enabled = false',
        );
        const sdk = `${cfg.data}/shared/android-sdk`;
        c.add(
          'android-sdk',
          yield* util.exists(`${sdk}/emulator/emulator`),
          `Android SDK in ${sdk}`,
          'agentctl install',
        );
      });

    const ios = (cfg: Cluster, c: Checks): Effect.Effect<void> =>
      Effect.gen(function* simulating() {
        if (!cfg.ios.enabled) return;
        const dir = `${cfg.data}/shared/ios`;
        const missing: string[] = [];
        for (const rel of ['x86sim.AppImage', 'applesim', `runtimes/${cfg.ios.runtime}`]) {
          if (!(yield* util.exists(`${dir}/${rel}`))) missing.push(rel);
        }
        c.add(
          'ios-assets',
          missing.length === 0,
          missing.length
            ? `iOS simulator files missing in ${dir}: ${missing.join(', ')}`
            : `iOS simulator files in ${dir}`,
          'agentctl ios install',
        );
        const gpu = yield* stacksRender.gpu();
        const path = gpu.nvidiaDevices.length
          ? gpu.nvidiaFiles.length
            ? 'NVIDIA'
            : 'NVIDIA devices, but no /etc/cdi/nvidia.yaml libraries (nvidia-ctk cdi generate): the agent falls back to its render node or the CPU'
          : gpu.render.length
            ? 'DRI render node'
            : 'CPU (no GPU found): give each agent 12g of memory or more, a CPU boot needs it';
        c.add('ios-gpu', true, `iOS simulator GPU path: ${path}`, '');
      });

    // An agent keeps the driver files it was started with: an upgrade takes them away under it.
    const agentDrivers = (cfg: Cluster, c: Checks): Effect.Effect<void, Fails> =>
      Effect.gen(function* driving() {
        const agents = cfg.agents.filter((a) => a.gpu);
        if (!agents.length) return;
        const loaded = yield* StacksRenderService.nvidiaDriver(util);
        c.add(
          'gpu-driver',
          loaded !== null,
          `NVIDIA driver ${loaded ?? 'not loaded'} (gpu = true: ${agents.map((a) => a.id).join(', ')})`,
          "install NVIDIA's driver on this machine (on WSL: on Windows), then agentctl apply; or remove gpu = true",
        );
        if (!loaded) return;
        for (const a of agents) {
          const [, ids] = yield* util.run(['docker', 'ps', '-aq', '--filter', `network=${render.network(a.id)}`], {
            check: false,
          });
          const all = ids.split(/\s+/).filter(Boolean);
          const format = '{{range .Config.Env}}{{println .}}{{end}}';
          const env = all.length
            ? (yield* util.run(['docker', 'inspect', '-f', format, ...all], { check: false }))[1]
            : '';
          const has = /^AGENTLAB_GPU=(.+)$/m.exec(env)?.[1];
          c.add(
            'gpu-agent',
            has === loaded,
            has ? `agent ${a.id} runs with NVIDIA driver ${has}` : `agent ${a.id} runs without the NVIDIA driver`,
            'agentctl apply gives it the driver that is loaded now',
          );
        }
      });

    const gpu = (cfg: Cluster, c: Checks): Effect.Effect<void, Fails> =>
      Effect.gen(function* carding() {
        if (cfg.gpu.enabled)
          c.add(
            'gpu',
            yield* util.exists(GPU_DEVICE),
            `${GPU_DEVICE} (the graphics card agents' Chrome draws on)`,
            'needs WSL 2 with a current graphics driver on Windows; or set [gpu] enabled = false',
          );
        yield* agentDrivers(cfg, c);
      });

    return { hostChecks, prerequisites, network, docker, sysbox, android, ios, gpu };
  }

  static layer: Layer.Layer<
    DoctorHostService,
    never,
    | Util
    | DoctorProbeService
    | DoctorWslService
    | DoctorStorageService
    | SetupPreflightService
    | SetupReadinessService
    | StacksRenderService
  > = Layer.effect(
    DoctorHostService,
    Effect.gen(function* made() {
      return DoctorHostService.of(
        DoctorHostService.make(
          yield* Util,
          yield* DoctorProbeService,
          yield* DoctorWslService,
          yield* DoctorStorageService,
          yield* SetupPreflightService,
          yield* SetupReadinessService,
          yield* StacksRenderService,
        ),
      );
    }),
  );
}
