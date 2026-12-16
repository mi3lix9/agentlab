// Updates that break a service roll back on their own: a deploy that moves a pinned image is checked, and one that does
// not come up is put back on the image before and held. The constants and what a compose file says are utils/rollout.ts.
import { Context, Effect, Layer } from 'effect';
import type { Cluster } from '@/core/config.ts';
import { Util, type Failed, type Plan, type UtilApi } from '@/core/util.ts';
import {
  deploy as stackFiles,
  images as imageNames,
  pins as pinNames,
  StacksDeployService,
  StacksHealthService,
  StacksImagesService,
  StacksPinsService,
  StacksRenderService,
  type StackKind,
} from '@/features/stacks/index.ts';
import {
  badSummary,
  composeImages,
  dataOf,
  FINE_STATES,
  movedBuilds,
  SNAPSHOT,
  STEADY_S,
  VERIFY_S,
  type Change,
  type ServiceSeen,
} from './utils/rollout.ts';
import type { RunFailure } from './utils/types.ts';

export interface UpdatesRollout {
  // the image a service's container runs, '' when it has none or it can't be read
  runningImage(cfg: Cluster, stack: string, service: string): Effect.Effect<string, RunFailure>;
  // the services of a stack about to move to another pinned image
  changes(cfg: Cluster, stack: string, text: string): Effect.Effect<Change[], RunFailure>;
  // '' once every service has stayed up STEADY_S (healthy, if it has a health check); else why not
  verify(cfg: Cluster, stack: string, services: readonly string[]): Effect.Effect<string, RunFailure>;
  // deploy.deploy, then the check above for every service whose pinned image changed; a failure rolls those back
  deployStack(
    cfg: Cluster,
    stack: string,
    kind: StackKind,
    key: string | null,
    plan: Plan,
    force?: boolean,
  ): Effect.Effect<boolean, RunFailure>;
  // the build pins that differ from what the image before was built from, held at their new value; as `name version`
  holdBuilds(cfg: Cluster, before: Record<string, string>, check: string, log: string): Effect.Effect<string[]>;
  // build our images not yet built from this release. A build that failed in a step of its own, with build pins newer
  // than the last image's, holds those and builds the agent image again on the previous ones. A build that died on its
  // way (a cancelled export, a builder that went away) is the machine's: the same build runs once more, from its cache,
  // and holds nothing. A timeout fails as it is. The images built
  build(cfg: Cluster, plan: Plan, before: Record<string, string> | null): Effect.Effect<string[], RunFailure>;
  // whether this run built an agent image other than the one it kept as the previous
  agentImageChanged(cfg: Cluster): Effect.Effect<boolean, RunFailure>;
  // a failed update that built a new agent image: the previous image back under the agent tag, and each agent that isn't
  // healthy deployed again on it. Only agents that aren't healthy blame the image: then its changed build pins are held;
  // an update that failed for another reason holds nothing. What was held, as `name version`
  rollBackAgentImage(
    cfg: Cluster,
    plan: Plan,
    before: Record<string, string>,
    why: string,
  ): Effect.Effect<string[], RunFailure>;
}

export class UpdatesRolloutService extends Context.Service<UpdatesRolloutService, UpdatesRollout>()(
  'agentlab/updates/UpdatesRolloutService',
) {
  static make(
    util: UtilApi,
    stacks: {
      deploy: Context.Service.Shape<typeof StacksDeployService>;
      health: Context.Service.Shape<typeof StacksHealthService>;
      images: Context.Service.Shape<typeof StacksImagesService>;
      pins: Context.Service.Shape<typeof StacksPinsService>;
      render: Context.Service.Shape<typeof StacksRenderService>;
    },
  ): UpdatesRollout {
    const { deploy, health, images, pins, render } = stacks;

    const firstContainer = (
      cfg: Cluster,
      stack: string,
      service: string,
    ): Effect.Effect<string | undefined, RunFailure> =>
      Effect.map(deploy.containers(cfg, stack, service, true), (ids) => ids[0]);

    const runningImage = (cfg: Cluster, stack: string, service: string): Effect.Effect<string, RunFailure> =>
      Effect.gen(function* inspecting() {
        const id = yield* firstContainer(cfg, stack, service);
        if (!id) return '';
        const [rc, out] = yield* util.run(['docker', 'inspect', '-f', '{{.Config.Image}}', id], { check: false });
        return rc === 0 ? out.trim() : '';
      });

    const changes = (cfg: Cluster, stack: string, text: string): Effect.Effect<Change[], RunFailure> =>
      Effect.gen(function* comparing() {
        const out: Change[] = [];
        for (const [service, to] of composeImages(text)) {
          const pin = yield* pins.pinOf(to);
          if (!pin) continue;
          const from = yield* runningImage(cfg, stack, service);
          if (from && from !== to) out.push({ service, pin, from, to, data: dataOf(cfg, stack, service) });
        }
        return out;
      });

    const snapshot = (dir: string): Effect.Effect<void, RunFailure> =>
      Effect.gen(function* copying() {
        if (!(yield* util.exists(dir))) return;
        yield* util.run(['rm', '-rf', `${dir}${SNAPSHOT}`]);
        yield* util.run(['cp', '-a', '--reflink=auto', dir, `${dir}${SNAPSHOT}`]);
      });

    const restore = (dir: string): Effect.Effect<void, RunFailure> =>
      Effect.gen(function* restoring() {
        if (!(yield* util.exists(`${dir}${SNAPSHOT}`))) return;
        yield* util.run(['rm', '-rf', dir]);
        yield* util.run(['mv', `${dir}${SNAPSHOT}`, dir]);
      });

    const drop = (dir: string): Effect.Effect<void, RunFailure> =>
      Effect.asVoid(util.run(['rm', '-rf', `${dir}${SNAPSHOT}`], { check: false }));

    const logs = (cfg: Cluster, stack: string, service: string): Effect.Effect<string, RunFailure> =>
      Effect.gen(function* reading() {
        const id = yield* firstContainer(cfg, stack, service);
        return id ? (yield* util.run(['docker', 'logs', '--tail', '30', id], { check: false }))[1] : '';
      });

    const restarts = (cfg: Cluster, stack: string, service: string): Effect.Effect<number, RunFailure> =>
      Effect.gen(function* counting() {
        const id = yield* firstContainer(cfg, stack, service);
        if (!id) return 0;
        const [, out] = yield* util.run(['docker', 'inspect', '-f', '{{.RestartCount}}', id], { check: false });
        return Number(out.trim()) || 0;
      });

    const verify = (cfg: Cluster, stack: string, services: readonly string[]): Effect.Effect<string, RunFailure> =>
      Effect.gen(function* verifying() {
        const deadline = (yield* util.now) + VERIFY_S;
        yield* util.sleep(STEADY_S);
        for (;;) {
          const states: ServiceSeen[] = [];
          for (const s of services) {
            const [st, detail] = yield* health.serviceState(cfg, stack, s);
            states.push([s, st, detail, yield* restarts(cfg, stack, s)]);
          }
          const bad = states.filter(([, st, , n]) => !FINE_STATES.includes(st) || n);
          if (bad.length) return badSummary(bad);
          const starting = states.filter(([, st]) => st === 'starting');
          if (!starting.length) return '';
          if ((yield* util.now) >= deadline)
            return starting.map(([s]) => `${s} still starting after ${VERIFY_S / 60} min`).join('; ');
          yield* util.sleep(10);
        }
      });

    // the pins of a changed stack held back, its services stopped and their data put back, then deployed again
    const rolledBack = (
      cfg: Cluster,
      args: { stack: string; kind: StackKind; key: string | null; plan: Plan; path: string },
      changing: Change[],
      why: string,
    ): Effect.Effect<void, RunFailure> =>
      Effect.gen(function* rollingBack() {
        const { stack, kind, key, plan, path } = args;
        for (const c of changing) {
          yield* pins.holdBack(
            cfg,
            `image:${c.pin}`,
            c.to,
            c.from,
            'deploy',
            `${why}\n${yield* logs(cfg, stack, c.service)}`,
          );
          for (const id of yield* deploy.containers(cfg, stack, c.service, true))
            yield* util.run(['docker', 'stop', id], { check: false });
          if (c.data) yield* restore(c.data);
        }
        const fresh = (yield* render.allFiles(cfg)).get(`compose/${stack}/docker-compose.yml`);
        if (fresh) yield* util.writeIfChanged(path, fresh);
        yield* deploy.deploy(cfg, stack, kind, key, plan, true);
        yield* util.warn(
          `${stack}: ${changing.map((c) => c.to).join(', ')} did not come up (${why.slice(0, 300)}); rolled back to ` +
            `${changing.map((c) => c.from).join(', ')} and held until a newer version`,
        );
      });

    const deployStack = (
      cfg: Cluster,
      stack: string,
      kind: StackKind,
      key: string | null,
      plan: Plan,
      force = false,
    ): Effect.Effect<boolean, RunFailure> =>
      Effect.gen(function* deploying() {
        const path = stackFiles.composeFile(cfg, stack);
        if (plan.dry || !(yield* util.exists(path))) return yield* deploy.deploy(cfg, stack, kind, key, plan, force);
        const text = (yield* util.readText(path)) ?? '';
        const going = (yield* deploy.whyDeploy(cfg, stack, text, force)).deploys();
        const changing = going ? yield* changes(cfg, stack, text) : [];
        if (!changing.length) return yield* deploy.deploy(cfg, stack, kind, key, plan, force);
        for (const c of changing) if (c.data) yield* snapshot(c.data);
        const why = yield* deploy.deploy(cfg, stack, kind, key, plan, force).pipe(
          Effect.flatMap(() =>
            verify(
              cfg,
              stack,
              changing.map((c) => c.service),
            ),
          ),
          Effect.catchTag('Failed', (error: Failed) => Effect.succeed(error.message)),
        );
        if (!why) {
          for (const c of changing) if (c.data) yield* drop(c.data);
          yield* util.say(`  ${stack}: ${changing.map((c) => `${c.service} ${c.to}`).join(', ')} up and steady`);
          return true;
        }
        yield* rolledBack(cfg, { stack, kind, key, plan, path }, changing, why);
        return true;
      });

    const holdBuilds = (
      cfg: Cluster,
      before: Record<string, string>,
      check: string,
      log: string,
    ): Effect.Effect<string[]> =>
      Effect.gen(function* holding() {
        const now = yield* pins.builds(cfg);
        const held: string[] = [];
        for (const [name, old, to] of movedBuilds(before, now, pinNames.BUILDS)) {
          yield* pins.holdBack(cfg, `build:${name}`, to, old, check, log);
          held.push(`${name} ${to}`);
        }
        return held;
      });

    const build = (
      cfg: Cluster,
      plan: Plan,
      before: Record<string, string> | null,
    ): Effect.Effect<string[], RunFailure> =>
      images.build(cfg, plan, undefined, 'stale').pipe(
        Effect.catchTag('Failed', (error: Failed) =>
          Effect.gen(function* retrying() {
            if (!pinNames.buildBlamesPins(error.message)) {
              yield* util.warn(
                `the images did not build (${error.message.slice(-200)}): not the versions' doing, building once more`,
              );
              return yield* images.build(cfg, plan, undefined, 'stale');
            }
            if (!before) return yield* error;
            const held = yield* holdBuilds(cfg, before, 'build', error.message);
            if (!held.length) return yield* error;
            yield* util.warn(
              `the agent image did not build with ${held.join(', ')}: held, building it on the versions before`,
            );
            return yield* images.build(cfg, plan, undefined, 'stale');
          }),
        ),
      );

    const imageId = (image: string): Effect.Effect<string, RunFailure> =>
      Effect.map(util.run(['docker', 'image', 'inspect', '-f', '{{.Id}}', image], { check: false }), ([, out]) =>
        out.trim(),
      );

    const agentImageChanged = (cfg: Cluster): Effect.Effect<boolean, RunFailure> =>
      Effect.gen(function* comparing() {
        const previous = yield* imageId(imageNames.PREVIOUS_AGENT);
        return Boolean(previous) && previous !== (yield* imageId(yield* images.ref(cfg, 'agent')));
      });

    const rollBackAgentImage = (
      cfg: Cluster,
      plan: Plan,
      before: Record<string, string>,
      why: string,
    ): Effect.Effect<string[], RunFailure> =>
      Effect.gen(function* rollingBack() {
        yield* util.run(['docker', 'tag', imageNames.PREVIOUS_AGENT, yield* images.ref(cfg, 'agent')]);
        const unhealthy = [];
        for (const a of cfg.agents.filter((x) => !x.image)) {
          if ((yield* health.state(cfg, a))[0] !== 'healthy') unhealthy.push(a);
        }
        if (!unhealthy.length) {
          yield* util.say(
            '  the update failed: the agent image goes back to the one before with the release (the agents were healthy)',
          );
          return [];
        }
        const held = yield* holdBuilds(cfg, before, 'health', why);
        for (const a of unhealthy) yield* deploy.deploy(cfg, `agentlab-agent-${a.id}`, 'agent', a.id, plan, true);
        yield* util.warn(
          `agents did not come up on the new agent image (${unhealthy.map((a) => a.id).join(', ')}): back on the one before${held.length ? `; held ${held.join(', ')}` : ''}`,
        );
        return held;
      });

    return {
      runningImage,
      changes,
      verify,
      deployStack,
      holdBuilds,
      build,
      agentImageChanged,
      rollBackAgentImage,
    };
  }

  static layer: Layer.Layer<
    UpdatesRolloutService,
    never,
    Util | StacksDeployService | StacksHealthService | StacksImagesService | StacksPinsService | StacksRenderService
  > = Layer.effect(
    UpdatesRolloutService,
    Effect.gen(function* made() {
      const util = yield* Util;
      const deploy = yield* StacksDeployService;
      const health = yield* StacksHealthService;
      const images = yield* StacksImagesService;
      const pins = yield* StacksPinsService;
      const render = yield* StacksRenderService;
      return UpdatesRolloutService.of(UpdatesRolloutService.make(util, { deploy, health, images, pins, render }));
    }),
  );
}
