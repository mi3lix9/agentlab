// A companion as it runs: restarted through Docker, waited on until it is up, and the agent that owns its checkout.
import { runtime } from '@agentlab/core/runtime';
import { Context, Effect, Layer } from 'effect';
import type { Cluster, CompanionCfg } from '@/core/config.ts';
import { Util, type Json, type UtilApi } from '@/core/util.ts';
import { deploy as deployed, render, StacksDeployService, type StacksDeploy } from '@/features/stacks/index.ts';
import { CompanionsStateService, type CompanionsState } from './state.service.ts';
import type { Inside } from './utils/checkout.ts';
import type { Fails } from '@/core/utils/calling.ts';
import { mergeAsk, mountMap, POLL_S, portAsk, SETTLE_S, START_TIMEOUT_S } from './utils/template.ts';

export interface CompanionsRun {
  // restart through Docker like the watcher does; false when the companion has no container (never deployed)
  restart(cfg: Cluster, comp: CompanionCfg): Effect.Effect<boolean, Fails>;
  // '' once the restarted companion is up (running and staying up, or cleanly 'not configured'), else why not
  cameUp(cfg: Cluster, comp: CompanionCfg, since: number): Effect.Effect<string>;
  // the checkout's agent running, with the checkout mounted: its git runs there; else null (the host's git)
  inside(cfg: Cluster, comp: CompanionCfg, path: string): Effect.Effect<Inside | null, Fails>;
  // start a chat in the companion's agent asking it to merge (or, with `changes`, to port its Python changes to the
  // TypeScript template); true once started
  askAgent(cfg: Cluster, comp: CompanionCfg, files: string, changes?: string): Effect.Effect<boolean, Fails>;
}

export class CompanionsRunService extends Context.Service<CompanionsRunService, CompanionsRun>()(
  'agentlab/companions/CompanionsRunService',
) {
  static make(util: UtilApi, deploy: StacksDeploy, state: CompanionsState): CompanionsRun {
    return {
      restart: (cfg, comp) =>
        Effect.gen(function* restarting() {
          const ids = yield* deploy.containers(cfg, `agentlab-companion-${comp.name}`, undefined, true);
          if (!ids.length) return false;
          yield* util.run(['docker', 'restart', ...ids], { timeout: 180 });
          return true;
        }),
      cameUp: (cfg, comp, since) =>
        Effect.gen(function* waiting() {
          const deadline = (yield* util.now) + START_TIMEOUT_S;
          let runningSince: number | null = null;
          let last: Json = {};
          while ((yield* util.now) < deadline) {
            const s = (yield* state.status(cfg, comp)) ?? {};
            const fresh = Number(s['updated'] ?? 0) >= since;
            const now = fresh ? s['state'] : null;
            last = s;
            if (now === 'failed' || now === 'stopped')
              return typeof s['error'] === 'string' && s['error'] ? s['error'] : `it ${now}`;
            if (now === 'not configured') return '';
            if (now === 'running') {
              runningSince ??= yield* util.now;
              if ((yield* util.now) - runningSince >= SETTLE_S) return '';
            } else {
              runningSince = null;
            }
            yield* util.sleep(POLL_S);
          }
          return `not up after ${START_TIMEOUT_S} s (last state: ${typeof last['state'] === 'string' ? last['state'] : 'unknown'})`;
        }),
      inside: (cfg, comp, path) =>
        Effect.gen(function* finding() {
          const agent = render.agentOf(cfg, comp);
          const container = (yield* deploy.containers(cfg, `agentlab-agent-${agent.id}`, 'agent'))[0];
          if (!container) return null;
          const [rc, out] = yield* util.run(['docker', 'inspect', '-f', '{{json .Mounts}}', container], {
            check: false,
          });
          if (rc) return null;
          let mounts: unknown;
          try {
            mounts = JSON.parse(out);
          } catch {
            return null;
          }
          const map = mountMap(mounts);
          return map(path) === null ? null : { container, map };
        }),
      askAgent: (cfg, comp, files, changes = '') =>
        Effect.gen(function* asking() {
          const agent = render.agentOf(cfg, comp);
          // a chat starts in a T3 project, and /workspace itself is none: its Accounts app makes the checkout one first
          const started = yield* deploy.askT3(cfg, agent, runtime.startChat, {
            project: `/workspace/companions/${comp.name}`,
            projectTitle: `${comp.name} companion`,
            title: changes ? `Port ${comp.name}'s changes to TypeScript` : `Merge the ${comp.name} template update`,
            prompt: changes ? portAsk(comp.name, files, changes) : mergeAsk(comp.name, files),
          });
          if (started === deployed.T3.STOPPED) return false;
          if (typeof started === 'object') return true;
          yield* util.warn(`${comp.name}: could not ask the ${agent.id} agent to merge the template: ${started}`);
          return false;
        }),
    };
  }

  static layer: Layer.Layer<CompanionsRunService, never, Util | StacksDeployService | CompanionsStateService> =
    Layer.effect(
      CompanionsRunService,
      Effect.gen(function* made() {
        return CompanionsRunService.of(
          CompanionsRunService.make(yield* Util, yield* StacksDeployService, yield* CompanionsStateService),
        );
      }),
    );
}
