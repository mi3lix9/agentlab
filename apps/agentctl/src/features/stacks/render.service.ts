// Everything agentctl generates from the config, as {path under <data>/rendered: text}: the pure rendering is
// utils/render.ts; this reads what it needs off the machine (the pinned images, the kvm group) and writes the files.
import { Context, Effect, Layer } from 'effect';
import { join } from 'node:path';
import type { AgentCfg, Cluster, CompanionCfg } from '@/core/config.ts';
import { Util, type Failed, type Plan, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import type { Doc } from '@/core/utils/yaml.ts';
import { StacksPinsService, type StacksPins } from './pins.service.ts';
import * as render from './utils/render.ts';
import type { Nvidia, Reads } from './utils/compose.ts';

export interface StacksRender {
  // what rendering reads off the machine: the images the stacks run and the kvm group's id
  reads(cfg: Cluster): Effect.Effect<Reads>;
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

export class StacksRenderService extends Context.Service<StacksRenderService, StacksRender>()(
  'agentlab/stacks/StacksRenderService',
) {
  static make(util: UtilApi, pins: StacksPins): StacksRender {
    const kvmGid = (): Effect.Effect<number | null> => Effect.map(util.readText('/etc/group'), render.kvmGidOf);

    // The host's NVIDIA driver, read only when an agent asks for the GPU.
    const nvidia = (): Effect.Effect<Nvidia | null> =>
      Effect.gen(function* readingNvidia() {
        const version = render.nvidiaVersionOf(yield* util.readText('/proc/driver/nvidia/version'));
        if (!version) return null;
        const devices: string[] = [];
        for (const d of render.NVIDIA_DEVICES) if (yield* util.exists(d)) devices.push(d);
        const libs: Nvidia['libs'] = [];
        for (const [name, so] of render.NVIDIA_LIBS) {
          for (const dir of render.NVIDIA_LIB_DIRS) {
            const host = `${dir}/lib${name}.so.${version}`;
            if (!(yield* util.exists(host))) continue;
            libs.push({ host, soname: `lib${name}.so.${so ?? version}` });
            break;
          }
        }
        const smi = (yield* util.exists('/usr/bin/nvidia-smi')) ? '/usr/bin/nvidia-smi' : null;
        return { version, devices, libs, smi };
      });

    const reads = (cfg: Cluster): Effect.Effect<Reads> =>
      Effect.gen(function* reading() {
        const gpu = cfg.agents.some((a) => a.gpu);
        return { images: yield* pins.images(cfg), kvm: yield* kvmGid(), nvidia: gpu ? yield* nvidia() : null };
      });

    const allFiles = (cfg: Cluster): Effect.Effect<Map<string, string>> =>
      Effect.map(reads(cfg), (r) => render.allFiles(cfg, r));

    return {
      reads,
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
