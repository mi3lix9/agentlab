// How agentctl reaches each place a coding agent runs (the places are asked side by side).
import { Context, Effect, Layer } from 'effect';
import type { Fails } from '@/core/utils/calling.ts';
import { HOST_AGENT_ADDRESS, type Cluster } from '@/core/config.ts';
import { Util, type UtilApi } from '@/core/util.ts';
import {
  HostAgentEnvironmentService,
  HostAgentProbeService,
  type HostAgentEnvironment,
  type HostAgentProbe,
} from '@/features/host-agent/index.ts';
import {
  StacksDeployService,
  StacksImagesService,
  render,
  type StacksDeploy,
  type StacksImages,
} from '@/features/stacks/index.ts';
import { curlSummary, hostSummaryScript, keyHeader, parseSummary, PROGRAM, SUMMARY_PATH } from './utils/codeindex.ts';

export interface CodeIndexProbe {
  // what `codebase-memory-mcp --version` printed there; null when missing or it does not run
  readonly image: (image: string) => Effect.Effect<string | null, Fails>;
  readonly container: (id: string) => Effect.Effect<string | null, Fails>;
  readonly host: (bin: string) => Effect.Effect<string | null>;
  readonly hostCache: (cfg: Cluster, bin: string) => Effect.Effect<string>;
  // inside the agent's container, where its Accounts app listens on every address
  readonly containerSummary: (id: string, key: string) => Effect.Effect<unknown, Fails>;
  // the host agent's Accounts app listens on the host's side of the edge network, which the firewall opens to that
  // network only: asked from the hub's container, as the hub asks it
  readonly hostSummary: (cfg: Cluster, key: string) => Effect.Effect<unknown, Fails>;
  readonly key: (cfg: Cluster, id: string) => Effect.Effect<string>;
}

export class CodeIndexProbeService extends Context.Service<CodeIndexProbeService, CodeIndexProbe>()(
  'agentlab/code-index/CodeIndexProbeService',
) {
  static make(
    util: UtilApi,
    deploy: StacksDeploy,
    images: StacksImages,
    hostProbe: HostAgentProbe,
    hostEnvironment: HostAgentEnvironment,
  ): CodeIndexProbe {
    // a command that ran out of time answered nothing (exit 124)
    const quietly = (cmd: string[], input?: string): Effect.Effect<[number, string], Fails> =>
      util
        .runAsync(cmd, { check: false, timeout: 90, ...(input === undefined ? {} : { input }) })
        .pipe(Effect.catchTag('TimeoutExpired', () => Effect.succeed<[number, string]>([124, 'timed out'])));

    const version = (cmd: string[]): Effect.Effect<string | null, Fails> =>
      Effect.map(quietly(cmd), ([rc, out]) => (rc ? null : out.trim()));

    // the Accounts app's summary as JSON; null when it did not answer
    const summary = (cmd: string[], key: string): Effect.Effect<unknown, Fails> =>
      Effect.gen(function* asking() {
        if (!key) return null;
        const [rc, out] = yield* quietly(curlSummary(cmd), keyHeader(key));
        return rc ? null : parseSummary(out);
      });

    return {
      image: (image) => images.codeIndexVersionAsync(image),
      container: (id) => version(['docker', 'exec', '-u', 'agent', id, PROGRAM, '--version']),
      host: (bin) => hostProbe.host.codeIndexVersion(bin),
      hostCache: (cfg, bin) =>
        Effect.flatMap(hostEnvironment.environment(cfg), (env) => hostProbe.host.codeIndexCacheRefused(bin, env)),
      containerSummary: (id, key) =>
        summary(
          [
            'docker',
            'exec',
            '-i',
            '-u',
            'agent',
            id,
            'curl',
            `http://127.0.0.1:${render.PORTS.accounts}${SUMMARY_PATH}`,
          ],
          key,
        ),
      hostSummary: (cfg, key) =>
        Effect.gen(function* asking() {
          const hub = (yield* deploy.containers(cfg, 'agentlab-core', 'hub'))[0];
          if (!hub || !key) return null;
          const url = `http://${HOST_AGENT_ADDRESS}:${render.PORTS.accounts}${SUMMARY_PATH}`;
          const [rc, out] = yield* quietly(['docker', 'exec', '-i', hub, 'bun', '-e', hostSummaryScript(url)], key);
          return rc ? null : parseSummary(out);
        }),
      key: (cfg, id) =>
        Effect.map(util.readText(`${cfg.data}/${render.ACCOUNTS_KEYS_DIR}/${id}.key`), (text) => (text ?? '').trim()),
    };
  }

  static layer: Layer.Layer<
    CodeIndexProbeService,
    never,
    Util | StacksDeployService | StacksImagesService | HostAgentProbeService | HostAgentEnvironmentService
  > = Layer.effect(
    CodeIndexProbeService,
    Effect.gen(function* made() {
      return CodeIndexProbeService.of(
        CodeIndexProbeService.make(
          yield* Util,
          yield* StacksDeployService,
          yield* StacksImagesService,
          yield* HostAgentProbeService,
          yield* HostAgentEnvironmentService,
        ),
      );
    }),
  );
}
