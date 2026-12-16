// The code index in every place a coding agent runs, judged against the pin: update shows it as one line, doctor as a
// check per place.
import { hubUrls } from '@agentlab/platform/cluster';
import { Context, Effect, Layer } from 'effect';
import type { Fails } from '@/core/utils/calling.ts';
import { HOST_AGENT_ID, type AgentCfg, type Cluster } from '@/core/config.ts';
import { Util, type UtilApi } from '@/core/util.ts';
import { hostagent } from '@/features/host-agent/index.ts';
import {
  StacksDeployService,
  StacksPinsService,
  codeIndexVersion,
  images,
  type Checks,
  type StacksDeploy,
  type StacksPins,
} from '@/features/stacks/index.ts';
import { CodeIndexProbeService, type CodeIndexProbe } from './probe.service.ts';
import { indexOf, judge, placeCheck, PROGRAM, RETRY_S, type Place, type Seen } from './utils/codeindex.ts';
import type { CodeIndexHealth } from '@agentlab/core/accounts';

export interface SurveyOptions {
  docker?: boolean; // false: Docker does not answer, so only the host agent
  tries?: number; // asks of each Accounts app
}

export interface CodeIndex {
  // every place a coding agent runs, judged against the pin: asked side by side (an agent's Accounts app that is still
  // starting is asked again, and no other place waits for it)
  readonly survey: (cfg: Cluster, opts?: SurveyOptions) => Effect.Effect<Place[], Fails>;
  // doctor: a check per place, each with its fix
  readonly checks: (cfg: Cluster, c: Checks, docker: boolean) => Effect.Effect<void, Fails>;
}

export class CodeIndexService extends Context.Service<CodeIndexService, CodeIndex>()(
  'agentlab/code-index/CodeIndexService',
) {
  static make(util: UtilApi, probe: CodeIndexProbe, deploy: StacksDeploy, pins: StacksPins): CodeIndex {
    // its Accounts app may still be starting right after a deploy: ask again a few times
    const ask = (
      once: Effect.Effect<unknown, Fails>,
      tries: number,
    ): Effect.Effect<CodeIndexHealth | null | undefined, Fails> =>
      Effect.gen(function* asking() {
        for (let i = 1; ; i++) {
          const got = indexOf(yield* once);
          if (got !== undefined || i >= tries) return got;
          yield* util.sleep(RETRY_S);
        }
      });

    const agentSeen = (
      cfg: Cluster,
      a: AgentCfg,
      pin: string,
    ): Effect.Effect<Omit<Seen, 'index'> & { container: string }, Fails> =>
      Effect.gen(function* seeing() {
        const container = (yield* deploy.containers(cfg, `agentlab-agent-${a.id}`, 'agent'))[0] ?? '';
        const base = { id: `code-index-${a.id}`, name: a.id, projects: true, container };
        if (!container) return { ...base, version: null, down: 'its container is not running', fixBinary: '' };
        if (a.image) {
          return {
            ...base,
            version: yield* probe.container(container),
            fixBinary: `put ${PROGRAM} ${pin} in its image ${a.image}`,
          };
        }
        const older = (yield* deploy.imageLag(container)).startsWith('runs an older ');
        return {
          ...base,
          version: yield* probe.container(container),
          ...(older ? { lag: 'it runs an older agent image' } : {}),
          // update recreates a container on the current image, --resume even mid-turn; the image itself is checked at build
          fixBinary: older ? 'agentctl update --resume' : 'agentctl images build agent, then agentctl update --resume',
        };
      });

    const survey = (cfg: Cluster, opts: SurveyOptions = {}): Effect.Effect<Place[], Fails> =>
      Effect.gen(function* surveying() {
        const pin = codeIndexVersion(yield* pins.builds(cfg));
        const hub = hubUrls(cfg).url;
        const tries = opts.tries ?? 1;
        const places: Effect.Effect<Place, Fails>[] = [];
        if (opts.docker !== false) {
          if (images.needed(cfg).includes('agent')) {
            const image = images.ref(cfg, 'agent');
            const seen = { id: 'code-index-image', name: 'agent image', projects: false };
            places.push(
              Effect.map(probe.image(image), (version) =>
                judge({ ...seen, version, fixBinary: 'agentctl images build agent' }, pin, hub),
              ),
            );
          }
          for (const a of cfg.agents) {
            places.push(
              Effect.gen(function* agent() {
                const { container, ...seen } = yield* agentSeen(cfg, a, pin);
                const key = yield* probe.key(cfg, a.id);
                const index = container ? yield* ask(probe.containerSummary(container, key), tries) : undefined;
                return judge({ ...seen, index }, pin, hub);
              }),
            );
          }
        }
        if (cfg.host_agent.enabled) {
          places.push(
            Effect.gen(function* host() {
              const key = yield* probe.key(cfg, HOST_AGENT_ID);
              const bin = hostagent.codeIndexLink(cfg);
              const refused = yield* probe.hostCache(cfg, bin);
              const seen: Seen = {
                id: 'host-agent-code-index',
                name: 'host agent',
                projects: true,
                version: yield* probe.host(bin),
                ...(refused ? { refused } : {}),
                index: yield* ask(probe.hostSummary(cfg, key), tries),
                fixBinary: 'agentctl host-agent setup', // it installs the pinned program again
              };
              return judge(seen, pin, hub);
            }),
          );
        }
        return yield* Effect.all(places, { concurrency: 'unbounded' });
      });

    const checks = (cfg: Cluster, c: Checks, docker: boolean): Effect.Effect<void, Fails> =>
      Effect.gen(function* checking() {
        if (!(yield* util.isRoot)) {
          c.sudo('code-index', "the code index in each agent's container and the host agent");
          return;
        }
        const pin = codeIndexVersion(yield* pins.builds(cfg));
        for (const p of yield* survey(cfg, { docker })) {
          const { ok, message } = placeCheck(p, pin);
          c.add(p.id, ok, message, p.fix, p.verdict === 'bad' ? 'error' : 'warning');
        }
      });

    return { survey, checks };
  }

  static layer: Layer.Layer<
    CodeIndexService,
    never,
    Util | CodeIndexProbeService | StacksDeployService | StacksPinsService
  > = Layer.effect(
    CodeIndexService,
    Effect.gen(function* made() {
      return CodeIndexService.of(
        CodeIndexService.make(
          yield* Util,
          yield* CodeIndexProbeService,
          yield* StacksDeployService,
          yield* StacksPinsService,
        ),
      );
    }),
  );
}
