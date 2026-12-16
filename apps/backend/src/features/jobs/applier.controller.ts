// The host API's job routes, for the hub: work handed to the host queue (a change an admin asks of the machine, a disk
// conversion), the schedules and what runs now, and the dependency upgrade's held updates, which need the schedule's
// next run. Nothing here takes a command line or a path; every name is checked against what the host knows.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { host as calls } from '@agentlab/core/host';
import { refuse } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '@/core/host-context.ts';
import { hostRoute, type HostRoute } from '@/core/utils/host-routes.ts';
import { DepsService } from '@/features/deps/index.ts';
import { JobsApplierService } from './applier.service.ts';

export class JobsApplierController extends Context.Service<
  JobsApplierController,
  { readonly routes: readonly HostRoute[] }
>()('agentlab/jobs/JobsApplierController', {
  make: Effect.gen(function* make() {
    const host = yield* HostContext;
    const applier = yield* JobsApplierService;
    const deps = yield* DepsService;
    return {
      routes: [
        hostRoute(calls.held, () => Effect.flatMap(applier.nextChore('deps-upgrade'), (next) => deps.held(next))),
        hostRoute(calls.manage, (input) =>
          Effect.gen(function* managing() {
            if (
              input.job.op === 'stack.deploy' &&
              !existsSync(join(host.paths.compose, input.job.stack, 'docker-compose.yml'))
            )
              return yield* Effect.fail(refuse(404, 'unknown stack'));
            if (input.job.op.startsWith('companion.') && 'companion' in input.job) {
              const name = input.job.companion;
              if (!host.cluster().companions.some((c) => c.name === name))
                return yield* Effect.fail(refuse(404, `no companion ${name}`));
            }
            return yield* Effect.promise(() => host.enqueue.manage(input.job, input.by));
          }),
        ),
        hostRoute(calls.convert, (input) => Effect.promise(() => host.enqueue.convert(input.disk, input.by))),
        hostRoute(calls.schedules, () => Effect.map(applier.schedules, (schedules) => ({ schedules }))),
        hostRoute(calls.runNow, (input) => applier.runNow(input.name)),
        hostRoute(calls.cleanupPreview, () => applier.previewCleanup),
      ],
    };
  }),
}) {
  static readonly layer: Layer.Layer<JobsApplierController, never, HostContext | JobsApplierService | DepsService> =
    Layer.effect(this, this.make);
}
