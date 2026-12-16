// The pinned codebase-memory-mcp installed and linked for the host agent's code index; the version it replaces stays for
// the chats still running its server, older ones go, as does the code index before it (repowise). One that is missing,
// does not run or reports another version is installed again. A failed install is a warning and leaves the link as it
// was (none at first); the update's code index line fails.
import { replaceLink } from '@agentlab/platform/files';
import { Context, Effect, Layer } from 'effect';
import { readdirSync, readlinkSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Cluster } from '@/core/config.ts';
import { Util, type Failed, type Plan, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import { pins as pinned, StacksPinsService, type StacksPins } from '@/features/stacks/index.ts';
import { HostAgentEnvironmentService, type HostAgentEnvironment } from './environment.service.ts';
import { HostAgentProbeService, type HostAgentProbe } from './probe.service.ts';
import { codeIndexDir, codeIndexLink, oldCodeIndex } from './utils/hostagent.ts';

type Failure = Failed | TimeoutExpired;

export interface HostAgentCodeIndex {
  readonly ensure: (cfg: Cluster, plan: Plan) => Effect.Effect<void, Failure>;
}

export class HostAgentCodeIndexService extends Context.Service<HostAgentCodeIndexService, HostAgentCodeIndex>()(
  'agentlab/host-agent/HostAgentCodeIndexService',
) {
  static make(
    util: UtilApi,
    probe: HostAgentProbe,
    environment: HostAgentEnvironment,
    pins: StacksPins,
  ): HostAgentCodeIndex {
    const { host } = probe;
    const ensure = (cfg: Cluster, plan: Plan): Effect.Effect<void, Failure> =>
      Effect.gen(function* indexing() {
        const version = pinned.codeIndexVersion(yield* pins.builds(cfg));
        const dir = codeIndexDir(cfg, version);
        const bin = `${dir}/codebase-memory-mcp`;
        const link = codeIndexLink(cfg);
        if (!pinned.names(yield* host.codeIndexVersion(bin), version)) {
          const again = (yield* util.exists(bin)) ? ' again (it did not run as that version)' : '';
          const why = yield* plan.change(
            `install codebase-memory-mcp ${version} for the host agent's code index${again}`,
            null,
            host.installCodeIndex(cfg, dir),
          );
          if (why) {
            yield* util.warn(
              `the host agent's code index waits: codebase-memory-mcp ${version} did not install (${why})`,
            );
            return;
          }
          if (!plan.dry && !pinned.names(yield* host.codeIndexVersion(bin), version)) {
            yield* util.warn(
              `the host agent's code index waits: codebase-memory-mcp ${version} installed but does not run as that version`,
            );
            return;
          }
        }
        const was = (yield* probe.lexists(link)) ? yield* Effect.sync(() => readlinkSync(link)) : '';
        if (was !== bin) {
          yield* plan.change(
            `link codebase-memory-mcp ${version} for the host agent`,
            null,
            Effect.sync(() => {
              replaceLink(bin, link);
              const versions = dirname(dir);
              const kept = new Set([dir, dirname(was)]);
              for (const v of readdirSync(versions)) {
                if (!kept.has(join(versions, v))) rmSync(join(versions, v), { recursive: true, force: true });
              }
            }),
          );
        }
        const refused = plan.dry ? '' : yield* host.codeIndexCacheRefused(link, yield* environment.environment(cfg));
        if (refused) yield* util.warn(`the host agent's code index waits: ${refused}`);
        const old: string[] = [];
        for (const p of oldCodeIndex(cfg)) if (yield* probe.lexists(p)) old.push(p);
        if (old.length) {
          yield* plan.change(
            'remove repowise, the code index before',
            null,
            Effect.sync(() => {
              for (const p of old) rmSync(p, { recursive: true, force: true });
            }),
          );
        }
      });
    return { ensure };
  }

  static layer: Layer.Layer<
    HostAgentCodeIndexService,
    never,
    Util | HostAgentProbeService | HostAgentEnvironmentService | StacksPinsService
  > = Layer.effect(
    HostAgentCodeIndexService,
    Effect.gen(function* made() {
      return HostAgentCodeIndexService.of(
        HostAgentCodeIndexService.make(
          yield* Util,
          yield* HostAgentProbeService,
          yield* HostAgentEnvironmentService,
          yield* StacksPinsService,
        ),
      );
    }),
  );
}
