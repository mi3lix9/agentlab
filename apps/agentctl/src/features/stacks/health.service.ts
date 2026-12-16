// Agent readiness: each container's own health check, not just "running". What their state means is utils/health.ts.
import { Context, Effect, Layer } from 'effect';
import type { Fails } from '@/core/utils/calling.ts';
import type { AgentCfg, Cluster } from '@/core/config.ts';
import { Steps, type StepsApi } from '@/core/steps.ts';
import { Failed, Util, type UtilApi } from '@/core/util.ts';
import { StacksDeployService, type StacksDeploy } from './deploy.service.ts';
import { StacksRenderService, type StacksRender } from './render.service.ts';
import {
  agentCheck,
  agentStateOf,
  coreCheck,
  MISSING_GRACE_S,
  parseState,
  READY_S,
  serviceStateOf,
  type AgentState,
  type Checks,
} from './utils/health.ts';
import { DOCKET_STACK } from './utils/render.ts';

export interface StacksHealth {
  // [state, detail]: healthy, starting, unhealthy, exited or missing; detail is the last health-check output
  state(cfg: Cluster, agent: AgentCfg): Effect.Effect<[AgentState, string], Fails>;
  // until every agent is healthy; fails naming each agent that isn't, and why
  waitReady(cfg: Cluster, timeoutS?: number): Effect.Effect<void, Fails>;
  // [state, detail] of one agentlab-core (or Docket) service
  serviceState(cfg: Cluster, stack: string, service: string): Effect.Effect<[string, string], Fails>;
  coreState(cfg: Cluster, service: string): Effect.Effect<[string, string], Fails>;
  // one check per core and Docket service
  coreChecks(cfg: Cluster, c: Checks): Effect.Effect<void, Fails>;
  // one check per agent
  checks(cfg: Cluster, c: Checks): Effect.Effect<void, Fails>;
}

export class StacksHealthService extends Context.Service<StacksHealthService, StacksHealth>()(
  'agentlab/stacks/StacksHealthService',
) {
  static make(util: UtilApi, steps: StepsApi, deploy: StacksDeploy, render: StacksRender): StacksHealth {
    const inspectState = (id: string): Effect.Effect<Record<string, unknown>, Fails> =>
      Effect.map(util.run(['docker', 'inspect', '-f', '{{json .State}}', id], { check: false }), ([rc, out]) =>
        parseState(rc, out),
      );

    const state = (cfg: Cluster, agent: AgentCfg): Effect.Effect<[AgentState, string], Fails> =>
      Effect.gen(function* looking() {
        const first = (yield* deploy.containers(cfg, `agentlab-agent-${agent.id}`, 'agent', true))[0];
        if (!first) return ['missing', 'no container'] as [AgentState, string];
        return agentStateOf(yield* inspectState(first));
      });

    const serviceState = (cfg: Cluster, stack: string, service: string): Effect.Effect<[string, string], Fails> =>
      Effect.gen(function* looking() {
        const first = (yield* deploy.containers(cfg, stack, service, true))[0];
        if (!first) return ['missing', 'no container'] as [string, string];
        return serviceStateOf(yield* inspectState(first));
      });

    const waitReady = (cfg: Cluster, timeoutS = READY_S): Effect.Effect<void, Fails> =>
      Effect.gen(function* waiting() {
        const start = yield* util.now;
        const deadline = start + timeoutS;
        let said: number | null = null;
        let waiting: [string, [AgentState, string]][] = [];
        const pause = 2; // a look is one local docker inspect: often, so a ready agent is seen as it is
        for (;;) {
          const states: [string, [AgentState, string]][] = [];
          for (const a of cfg.agents) states.push([a.id, yield* state(cfg, a)]);
          waiting = states.filter(([, s]) => s[0] !== 'healthy');
          const first = waiting.map(([id]) => id).sort()[0];
          yield* steps.progress({
            done: cfg.agents.length - waiting.length,
            total: cfg.agents.length,
            ...(first ? { item: first } : {}),
          });
          if (!waiting.length) return;
          const rolled = (yield* util.now) - start >= MISSING_GRACE_S;
          const stuck = waiting.filter(([, s]) => s[0] === 'exited' || (s[0] === 'missing' && rolled));
          if (stuck.length || (yield* util.now) >= deadline) break;
          if (said === null || (yield* util.now) - said >= 60) {
            yield* util.say(
              `  waiting for ${waiting
                .map(([id]) => id)
                .sort()
                .join(', ')} to finish starting (a first start downloads their tools)`,
            );
            said = yield* util.now;
          }
          yield* util.sleep(pause);
        }
        const lines = [...waiting]
          .sort(([x], [y]) => (x < y ? -1 : 1))
          .map(([id, [s, detail]]) => `${id}: ${s}${detail ? ` (${detail})` : ''}`);
        const hint = waiting.every(([, [s]]) => s === 'unhealthy')
          ? 'a first start stuck on a download recovers with a restart'
          : 'see docker logs <agent container> and the error above';
        return yield* new Failed(`not every agent is ready: ${lines.join('; ')}. ${hint}`);
      });

    const coreChecks = (cfg: Cluster, c: Checks): Effect.Effect<void, Fails> =>
      Effect.gen(function* checking() {
        const stacks: [string, string, string[]][] = [
          ['core', 'agentlab-core', Object.keys((yield* render.core(cfg)).services)],
          ['docket', DOCKET_STACK, ['docket', 'queue']],
        ];
        for (const [label, stack, services] of stacks) {
          for (const service of services) coreCheck(c, label, service, yield* serviceState(cfg, stack, service));
        }
      });

    const checks = (cfg: Cluster, c: Checks): Effect.Effect<void, Fails> =>
      Effect.gen(function* checking() {
        for (const a of cfg.agents) agentCheck(c, a.id, yield* state(cfg, a));
      });

    return {
      state,
      waitReady,
      serviceState,
      coreState: (cfg, service) => serviceState(cfg, 'agentlab-core', service),
      coreChecks,
      checks,
    };
  }

  static layer: Layer.Layer<StacksHealthService, never, Util | Steps | StacksDeployService | StacksRenderService> =
    Layer.effect(
      StacksHealthService,
      Effect.gen(function* made() {
        return StacksHealthService.of(
          StacksHealthService.make(yield* Util, yield* Steps, yield* StacksDeployService, yield* StacksRenderService),
        );
      }),
    );
}
