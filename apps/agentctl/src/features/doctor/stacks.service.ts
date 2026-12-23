// The checks of what runs on the cluster: stacks and their containers, Coolify, the host queue.
import { Context, Effect, Layer } from 'effect';
import type { Cluster, CompanionCfg } from '@/core/config.ts';
import { errorText, Util, type UtilApi } from '@/core/util.ts';
import { CompanionsStateService, type CompanionsState } from '@/features/companions/index.ts';
import {
  HOST_QUEUE_SOCKET,
  render,
  StacksCoolifyService,
  StacksDeployService,
  StacksQueuesService,
  type Checks,
} from '@/features/stacks/index.ts';
import { DoctorProbeService, type DoctorProbe } from './probe.service.ts';
import type { Fails } from '@/core/utils/calling.ts';
import { missingSecrets, t3ConnectOn } from './utils/stacks.ts';

type Coolify = typeof StacksCoolifyService.Service;
type Deploy = typeof StacksDeployService.Service;
type Queues = typeof StacksQueuesService.Service;

export interface DoctorStacks {
  // every stack up, each of its containers running; a companion stopped until its owner sets it up is a warning
  readonly stacks: (cfg: Cluster, c: Checks) => Effect.Effect<void, Fails>;
  // what a companion that stopped as "not configured" misses; '' when it is not in that state
  readonly unconfigured: (cfg: Cluster, comp: CompanionCfg) => Effect.Effect<string>;
  // a warning for each agent whose T3 Connect is on while the cluster's [t3] connect is off
  readonly t3Connect: (cfg: Cluster, c: Checks) => Effect.Effect<void, Fails>;
  // the Coolify API answers with its token
  readonly coolifyCheck: (cfg: Cluster, c: Checks) => Effect.Effect<void>;
  // the host queue's failed jobs: each waits for a person to retry or dismiss it on the hub
  readonly hostQueue: (c: Checks) => Effect.Effect<void>;
}

export class DoctorStacksService extends Context.Service<DoctorStacksService, DoctorStacks>()(
  'agentlab/doctor/DoctorStacksService',
) {
  static make(
    util: UtilApi,
    probe: DoctorProbe,
    deploy: Deploy,
    queues: Queues,
    coolify: Coolify,
    companions: CompanionsState,
  ): DoctorStacks {
    const unconfigured = (cfg: Cluster, comp: CompanionCfg): Effect.Effect<string> =>
      Effect.map(companions.status(cfg, comp), missingSecrets);

    const stacks = (cfg: Cluster, c: Checks): Effect.Effect<void, Fails> =>
      Effect.gen(function* stacking() {
        const companions = new Map(cfg.companions.map((comp) => [`agentlab-companion-${comp.name}`, comp]));
        for (const stack of render.stacks(cfg).keys()) {
          const up = new Set(yield* deploy.containers(cfg, stack));
          const down = (yield* deploy.containers(cfg, stack, undefined, true)).filter((id) => !up.has(id));
          const names: string[] = [];
          for (const id of down) {
            const [, name] = yield* util.run(['docker', 'inspect', '-f', '{{.Name}}', id], { check: false });
            names.push(name.trim().replace(/^\/+/, ''));
          }
          const comp = companions.get(stack);
          const unset = !up.size && comp ? yield* unconfigured(cfg, comp) : '';
          if (unset && comp) {
            // stopped by design until its owner adds its chat-app secrets: theirs to do, not the admin's
            const owner = render.agentOf(cfg, comp).owner;
            c.add(
              `stack-${stack}`,
              false,
              `${comp.name} companion (${owner}) is not configured: missing ${unset}`,
              `${owner} adds them on the hub (Companions → ${comp.display_name}), then restarts it`,
              'warning',
            );
          } else if (!up.size) {
            c.add(`stack-${stack}`, false, `${stack} not running`, 'agentctl apply');
          } else {
            // one stopped container (the hub after a disk shrink) takes a site down while the rest runs
            c.add(
              `stack-${stack}`,
              !down.length,
              down.length ? `${stack}: ${names.join(', ')} stopped` : `${stack} running`,
              down.length ? `docker start ${names.join(' ')}` : 'agentctl apply',
            );
          }
        }
      });

    // T3 Connect (T3's cloud relay, which skips the gate) on in an agent the cluster does not allow it for: it still runs
    // without the cluster's policy (an older container, or a T3 too old to read it)
    const t3Connect = (cfg: Cluster, c: Checks): Effect.Effect<void, Fails> =>
      Effect.gen(function* checking() {
        if (cfg.t3.connect) return;
        for (const a of cfg.agents) {
          const id = (yield* deploy.containers(cfg, `agentlab-agent-${a.id}`, 'agent'))[0];
          if (!id) continue;
          const [rc, out] = yield* util.run(['docker', 'exec', '-u', 'agent', id, 't3', 'status', '--json'], {
            check: false,
          });
          const on = rc === 0 ? t3ConnectOn(out) : null;
          if (on === null) continue; // T3's CLI did not answer: nothing to say
          c.add(
            `t3-connect-${a.id}`,
            !on,
            on
              ? `${a.id}: T3 Connect is on, and [t3] connect is off: it reaches the agent without the gate`
              : `${a.id}: T3 Connect is off`,
            'agentctl update --resume (the agent restarts on the cluster’s T3 policy), or [t3] connect = true to allow it',
            'warning',
          );
        }
      });

    const coolifyCheck = (cfg: Cluster, c: Checks): Effect.Effect<void> =>
      Effect.gen(function* checking() {
        if (cfg.deploy !== 'coolify') return;
        if ((yield* probe.privateFile(cfg.coolify.token_file)) === null) {
          c.sudo('coolify', 'the Coolify API (its token is root-only)');
          return;
        }
        yield* coolify.call(cfg, 'GET', '/version').pipe(
          Effect.flatMap(() =>
            Effect.sync(() => {
              c.add('coolify', true, 'Coolify API reachable');
            }),
          ),
          Effect.catch((error) =>
            Effect.sync(() => {
              c.add(
                'coolify',
                false,
                `Coolify: ${errorText(error)}`,
                `create an API token in Coolify (${cfg.coolify.url} → Keys & Tokens → API tokens, permission root), ` +
                  'then agentctl secret set coolify',
              );
            }),
          ),
        );
      });

    const hostQueue = (c: Checks): Effect.Effect<void> =>
      Effect.gen(function* queuing() {
        const jobs = yield* queues.hostJobs();
        if (jobs === null) {
          c.add(
            'host-queue',
            false,
            `the host queue (${HOST_QUEUE_SOCKET}) does not answer`,
            'systemctl restart agentlab-queue.service; then agentctl doctor',
            'warning',
          );
          return;
        }
        const failed = jobs.filter((j) => j.state === 'failed');
        c.add(
          'host-jobs',
          !failed.length,
          failed.length
            ? `host jobs failed: ${failed.map((j) => `${j.title} (${j.failedReason ?? 'no reason'})`).join('; ')}`
            : 'no failed host jobs',
          'retry or dismiss them on the hub (Services), after fixing the cause',
          'warning',
        );
      });

    return { stacks, unconfigured, t3Connect, coolifyCheck, hostQueue };
  }

  static layer: Layer.Layer<
    DoctorStacksService,
    never,
    | Util
    | DoctorProbeService
    | StacksDeployService
    | StacksQueuesService
    | StacksCoolifyService
    | CompanionsStateService
  > = Layer.effect(
    DoctorStacksService,
    Effect.gen(function* made() {
      return DoctorStacksService.of(
        DoctorStacksService.make(
          yield* Util,
          yield* DoctorProbeService,
          yield* StacksDeployService,
          yield* StacksQueuesService,
          yield* StacksCoolifyService,
          yield* CompanionsStateService,
        ),
      );
    }),
  );
}
