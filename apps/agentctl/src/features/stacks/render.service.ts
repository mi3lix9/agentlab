// Everything agentctl generates from the config, as {path under <data>/rendered: text}: the pure rendering is
// utils/render.ts; this reads what it needs off the machine (the pinned images, the kvm group, the GPU) and writes the files.
import { Context, Effect, Layer } from 'effect';
import { join } from 'node:path';
import type { AgentCfg, Cluster, CompanionCfg } from '@/core/config.ts';
import { Util, type Failed, type Plan, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import type { Doc } from '@/core/utils/yaml.ts';
import { StacksPinsService, type StacksPins } from './pins.service.ts';
import * as render from './utils/render.ts';
import { GPU_DEVICE, GPU_DRIVERS, type Gpu, type Nvidia, type Reads } from './utils/compose.ts';

export interface StacksRender {
  // what rendering reads off the machine: the images the stacks run, the kvm group's id and the GPU for iOS
  reads(cfg: Cluster): Effect.Effect<Reads>;
  // the GPU this host offers an agent: render nodes, udmabuf, NVIDIA's devices and the libraries its CDI spec lists
  gpu(): Effect.Effect<Gpu>;
  // the group id of kvm, or null without it
  kvmGid(): Effect.Effect<number | null>;
  core(cfg: Cluster): Effect.Effect<Doc & { services: Record<string, Doc> }>;
  edgeService(cfg: Cluster): Effect.Effect<Doc>;
  cloudflaredService(cfg: Cluster): Effect.Effect<Doc>;
  tinyauthService(cfg: Cluster): Effect.Effect<Doc>;
  docket(cfg: Cluster): Effect.Effect<Doc>;
  agent(cfg: Cluster, a: AgentCfg): Effect.Effect<Doc>;
  files(cfg: Cluster, a: AgentCfg): Effect.Effect<Doc>;
  bark(cfg: Cluster): Effect.Effect<Doc>;
  companion(cfg: Cluster, comp: CompanionCfg): Effect.Effect<Doc>;
  // every file agentctl renders: {path under <data>/rendered: text}
  allFiles(cfg: Cluster): Effect.Effect<Map<string, string>>;
  // the host folders and files any rendered container mounts writable (named volumes aside)
  writableMounts(cfg: Cluster): Effect.Effect<string[]>;
  // writes each rendered file that differs from what's on disk; the paths changed
  writeRendered(cfg: Cluster, plan: Plan): Effect.Effect<string[], Failed | TimeoutExpired>;
}

const NO_GPU: Gpu = { render: [], udmabuf: false, nvidiaDevices: [], nvidiaFiles: [] };
const NVIDIA_DEVICES = [
  '/dev/nvidia0',
  '/dev/nvidiactl',
  '/dev/nvidia-uvm',
  '/dev/nvidia-uvm-tools',
  '/dev/nvidia-modeset',
];

export class StacksRenderService extends Context.Service<StacksRenderService, StacksRender>()(
  'agentlab/stacks/StacksRenderService',
) {
  // the NVIDIA driver this machine runs: its version, 'wsl' for the one WSL shares from Windows, null for none
  static nvidiaDriver(util: Pick<UtilApi, 'exists' | 'readText'>): Effect.Effect<string | null> {
    return Effect.gen(function* reading() {
      if ((yield* util.exists(GPU_DEVICE)) && (yield* util.exists(render.WSL_SMI))) return 'wsl';
      return render.nvidiaVersionOf(yield* util.readText('/proc/driver/nvidia/version'));
    });
  }

  static make(util: UtilApi, pins: StacksPins): StacksRender {
    const kvmGid = (): Effect.Effect<number | null> => Effect.map(util.readText('/etc/group'), render.kvmGidOf);

    const gpu = (): Effect.Effect<Gpu> =>
      Effect.gen(function* reading() {
        const present = yield* Effect.forEach(NVIDIA_DEVICES, (p) => util.exists(p));
        return {
          render: (yield* util.list('/dev/dri')).filter((n) => n.startsWith('renderD')).map((n) => `/dev/dri/${n}`),
          udmabuf: yield* util.exists('/dev/udmabuf'),
          nvidiaDevices: NVIDIA_DEVICES.filter((_, i) => present[i]),
          nvidiaFiles: render.nvidiaFilesOf(yield* util.readText('/etc/cdi/nvidia.yaml')),
        };
      });

    // the engine, Apple's parts and the [ios] runtime, as agentctl ios install leaves them
    const iosInstalled = (cfg: Cluster): Effect.Effect<boolean> =>
      Effect.gen(function* installed() {
        const dir = join(cfg.data, 'shared', 'ios');
        return (
          (yield* util.isFile(join(dir, 'x86sim.AppImage'))) &&
          (yield* util.isDir(join(dir, 'applesim'))) &&
          (yield* util.isDir(join(dir, 'runtimes', cfg.ios.runtime)))
        );
      });

    // The host's NVIDIA driver, read only when an agent asks for the GPU.
    const nvidia: Effect.Effect<Nvidia | null> = Effect.gen(function* readingNvidia() {
      const version = yield* StacksRenderService.nvidiaDriver(util);
      if (version === 'wsl') {
        return {
          version,
          devices: [GPU_DEVICE],
          volumes: [`${GPU_DRIVERS}:${GPU_DRIVERS}:ro`, `${render.WSL_SMI}:${render.NVIDIA_SMI}:ro`],
          libraries: `${GPU_DRIVERS}/lib`,
        };
      }
      if (!version) return null;
      const devices: string[] = [];
      for (const d of render.NVIDIA_DEVICES) if (yield* util.exists(d)) devices.push(d);
      const volumes: string[] = [];
      for (const [name, so] of render.NVIDIA_LIBS) {
        for (const dir of render.NVIDIA_LIB_DIRS) {
          const host = `${dir}/lib${name}.so.${version}`;
          if (!(yield* util.exists(host))) continue;
          volumes.push(`${host}:${render.NVIDIA_LIB_MOUNT}/lib${name}.so.${so ?? version}:ro`);
          break;
        }
      }
      if (yield* util.exists('/usr/bin/nvidia-smi')) volumes.push(`/usr/bin/nvidia-smi:${render.NVIDIA_SMI}:ro`);
      return { version, devices, volumes, libraries: render.NVIDIA_LIB_MOUNT };
    });

    const reads = (cfg: Cluster): Effect.Effect<Reads> =>
      Effect.gen(function* reading() {
        return {
          images: yield* pins.images(cfg),
          kvm: yield* kvmGid(),
          gpu: yield* util.exists(GPU_DEVICE),
          nvidia: cfg.agents.some((a) => a.gpu) ? yield* nvidia : null,
          iosGpu: cfg.ios.enabled ? yield* gpu() : NO_GPU,
          ios: cfg.ios.enabled && (yield* iosInstalled(cfg)),
        };
      });

    const allFiles = (cfg: Cluster): Effect.Effect<Map<string, string>> =>
      Effect.map(reads(cfg), (r) => render.allFiles(cfg, r));

    return {
      reads,
      gpu,
      kvmGid,
      core: (cfg) => Effect.map(reads(cfg), (r) => render.core(cfg, r)),
      edgeService: (cfg) => Effect.map(reads(cfg), (r) => render.edgeService(cfg, r)),
      cloudflaredService: (cfg) => Effect.map(reads(cfg), (r) => render.cloudflaredService(cfg, r)),
      tinyauthService: (cfg) => Effect.map(reads(cfg), (r) => render.tinyauthService(cfg, r)),
      docket: (cfg) => Effect.map(reads(cfg), (r) => render.docket(cfg, r)),
      agent: (cfg, a) => Effect.map(reads(cfg), (r) => render.agent(cfg, r, a)),
      files: (cfg, a) => Effect.map(reads(cfg), (r) => render.files(cfg, r, a)),
      bark: (cfg) => Effect.map(reads(cfg), (r) => render.bark(cfg, r)),
      companion: (cfg, comp) => Effect.map(reads(cfg), (r) => render.companion(cfg, r, comp)),
      allFiles,
      writableMounts: (cfg) => Effect.map(reads(cfg), (r) => render.writableMounts(cfg, r)),
      writeRendered: (cfg, plan) =>
        Effect.gen(function* writing() {
          const changed: string[] = [];
          for (const [rel, text] of yield* allFiles(cfg)) {
            const path = join(cfg.data, 'rendered', rel);
            if (!(yield* util.differs(path, text))) continue;
            changed.push(rel);
            yield* plan.change(`write rendered/${rel}`, null, util.writeIfChanged(path, text));
          }
          return changed;
        }),
    };
  }

  static layer: Layer.Layer<StacksRenderService, never, Util | StacksPinsService> = Layer.effect(
    StacksRenderService,
    Effect.gen(function* made() {
      return StacksRenderService.of(StacksRenderService.make(yield* Util, yield* StacksPinsService));
    }),
  );
}
