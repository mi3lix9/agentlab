// What the host agent has and is: its tools and sign-ins, what agentctl last set in its T3, the folders a container can
// write, and its status.
import { Context, Effect, Layer } from 'effect';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import type { Cluster } from '@/core/config.ts';
import { isObject, Util, type Failed, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import { StacksRenderService, type StacksRender } from '@/features/stacks/index.ts';
import { HostAgentProbeService, type HostAgentProbe } from './probe.service.ts';
import {
  appliedPath,
  parseApplied,
  POOL_CONFIG,
  shortUrl,
  SIGN_INS,
  signIns,
  T3_SETTINGS,
  TOOLS,
  unsafePaths,
  url,
  type Applied,
  type HostAgentStatus,
} from './utils/hostagent.ts';

type Failure = Failed | TimeoutExpired;

export interface HostAgentState {
  readonly missingTools: (home: string) => Effect.Effect<string[]>;
  // each sign-in, its own or through its pool (an account in TeamClaude counts for Claude or Codex)
  readonly signedIn: (home: string) => Effect.Effect<Record<string, boolean>>;
  // the text of one sign-in file (a SIGN_INS name) in its home; undefined when it is missing, a link or not a regular file
  readonly readSignIn: (home: string, name: string) => Effect.Effect<string | undefined>;
  // Codex turned off in its T3 (Settings → Providers): its sign-in isn't missed
  readonly codexOff: (home: string) => Effect.Effect<boolean>;
  readonly readApplied: (cfg: Cluster) => Effect.Effect<Applied>;
  // the host folders a container can write: every rendered mount that isn't read-only, and every running or stopped
  // container's (Coolify's and other stacks' too)
  readonly containerWritable: (cfg: Cluster) => Effect.Effect<string[], Failure>;
  // [host_agent] projects and context a container could write, with the mount that makes them so
  readonly unsafePaths: (cfg: Cluster, writable: string[]) => Effect.Effect<[string, string][]>;
  readonly collect: (cfg: Cluster) => Effect.Effect<HostAgentStatus, Failure>;
}

export class HostAgentStateService extends Context.Service<HostAgentStateService, HostAgentState>()(
  'agentlab/host-agent/HostAgentStateService',
) {
  static make(util: UtilApi, probe: HostAgentProbe, render: StacksRender): HostAgentState {
    const missingTools = (home: string): Effect.Effect<string[]> =>
      Effect.gen(function* missing() {
        const out: string[] = [];
        for (const [name, rel] of Object.entries(TOOLS)) if (!(yield* util.exists(`${home}/${rel}`))) out.push(name);
        return out;
      });

    const signedIn = (home: string): Effect.Effect<Record<string, boolean>> =>
      Effect.gen(function* signing() {
        const present: Record<string, boolean> = {};
        for (const [name, rel] of Object.entries(SIGN_INS)) present[name] = yield* util.isFile(`${home}/${rel}`);
        const text = yield* util.readText(`${home}/${POOL_CONFIG}`);
        const pool = yield* Effect.sync((): unknown => {
          try {
            return JSON.parse(text ?? '') as unknown;
          } catch {
            return undefined;
          }
        });
        return signIns(present, pool);
      });

    const readSignIn = (home: string, name: string): Effect.Effect<string | undefined> =>
      Effect.sync(() => {
        const rel = SIGN_INS[name];
        if (!rel) return undefined;
        let fd: number | undefined;
        try {
          fd = openSync(`${home}/${rel}`, constants.O_RDONLY | constants.O_NOFOLLOW);
          return fstatSync(fd).isFile() ? readFileSync(fd, 'utf8') : undefined;
        } catch {
          return undefined;
        } finally {
          if (fd !== undefined) closeSync(fd);
        }
      });

    const codexOff = (home: string): Effect.Effect<boolean> =>
      Effect.map(util.loadObject(`${home}/${T3_SETTINGS}`), (settings) => {
        const instances = settings['providerInstances'];
        const codex = isObject(instances) ? instances['codex'] : undefined;
        return isObject(codex) && codex['enabled'] === false;
      });

    const collect = (cfg: Cluster): Effect.Effect<HostAgentStatus, Failure> =>
      Effect.gen(function* collecting() {
        const ha = cfg.host_agent;
        const on = ha.enabled;
        const missing = on ? yield* missingTools(ha.home) : [];
        return {
          enabled: on,
          active: on && (yield* probe.host.active),
          url: on ? shortUrl(cfg) : '',
          full_url: on ? url(cfg) : '',
          tools: on ? Object.fromEntries(Object.keys(TOOLS).map((name) => [name, !missing.includes(name)])) : {},
          signed_in: on ? yield* signedIn(ha.home) : {},
        };
      });

    return {
      missingTools,
      signedIn,
      readSignIn,
      codexOff,
      readApplied: (cfg) => Effect.map(util.loadObject(appliedPath(cfg)), parseApplied),
      containerWritable: (cfg) =>
        Effect.gen(function* writable() {
          const rendered = yield* render.writableMounts(cfg);
          const running = yield* probe.host.dockerMounts;
          return [...new Set([...rendered, ...running])].sort();
        }),
      unsafePaths: (cfg, writable) =>
        Effect.gen(function* unsafe() {
          const ha = cfg.host_agent;
          const real = new Map<string, string>();
          for (const p of [...ha.projects.map((q) => q.path), ...(ha.context ? [ha.context] : [])]) {
            real.set(p, yield* probe.realpath(p));
          }
          return unsafePaths(cfg, writable, (p) => real.get(p) ?? p);
        }),
      collect,
    };
  }

  static layer: Layer.Layer<HostAgentStateService, never, Util | HostAgentProbeService | StacksRenderService> =
    Layer.effect(
      HostAgentStateService,
      Effect.gen(function* made() {
        return HostAgentStateService.of(
          HostAgentStateService.make(yield* Util, yield* HostAgentProbeService, yield* StacksRenderService),
        );
      }),
    );
}
