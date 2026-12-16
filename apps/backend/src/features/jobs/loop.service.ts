// The watcher's sensing loops: every 30 s storage, secrets and containers (each fix it finds becomes a job); every 15 s
// the alerts; every second the agents' request folders. They produce jobs and notices; they aren't jobs themselves.
// Each check is a feature's service; a failing one is said on the activity log and never stops the others. The loop is
// one effect that runs until it is interrupted (the watcher's scope closing).
import { readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Context, Effect, Layer } from 'effect';
import { AlertsApplierService } from '@/features/alerts/index.ts';
import { CompanionsRequestsService, type QueueRequest } from '@/features/companions/index.ts';
import { SecretsApplierService, type SecretsState } from '@/features/secrets/index.ts';
import { StacksApplierService } from '@/features/stacks/index.ts';
import { StorageApplierService, type StorageState } from '@/features/storage/index.ts';
import { T3FrontendBuildService } from '@/features/t3-frontend/index.ts';
import { HostContext } from '@/core/host-context.ts';
import { failing } from '@/core/errors.ts';
import { ALERTS_EVERY_MS, CHECK_EVERY_MS, REQUEST_POLL_MS } from '@/core/utils/host-settings.ts';
import { JobsApplierService } from './applier.service.ts';
import type { Queues } from './utils/enqueue.ts';
import { guarded, LOG_KEPT_MS, scheduleKey } from './utils/loop.ts';

type State = StorageState & SecretsState;

export class JobsLoopService extends Context.Service<
  JobsLoopService,
  { readonly watch: Effect.Effect<void> } // runs until interrupted
>()('agentlab/jobs/JobsLoopService') {
  static make(queues: Queues, queueRequest: QueueRequest) {
    return Effect.gen(function* make() {
      const host = yield* HostContext;
      const storage = yield* StorageApplierService;
      const secrets = yield* SecretsApplierService;
      const stacks = yield* StacksApplierService;
      const alerts = yield* AlertsApplierService;
      const requests = yield* CompanionsRequestsService;
      const frontend = yield* T3FrontendBuildService;
      const jobs = yield* JobsApplierService;

      // Job logs whose job the queue no longer has, a week after they were last written.
      const pruneLogs = Effect.tryPromise({
        try: async () => {
          const dir = join(host.paths.watch, 'jobs');
          let names: string[];
          try {
            names = readdirSync(dir);
          } catch {
            return;
          }
          for (const name of names) {
            if (!name.endsWith('.log')) continue;
            const id = name.slice(0, -4);
            const path = join(dir, name);
            if (Date.now() - statSync(path).mtimeMs < LOG_KEPT_MS) continue;
            const kept = await Promise.all(Object.values(queues).map((q) => q.getJob(id)));
            if (!kept.some(Boolean)) rmSync(path, { force: true });
          }
        },
        catch: failing('job logs'),
      });

      const checkOnce = Effect.gen(function* checking() {
        const state = yield* Effect.sync((): State => {
          const loaded = host.store.load('state.json');
          return typeof loaded === 'object' && loaded !== null ? loaded : {};
        });
        yield* guarded(host, 'storage', storage.check(state));
        yield* guarded(host, 'secrets', secrets.check(state));
        yield* guarded(host, 'containers', stacks.check);
        yield* guarded(host, 't3 frontend', frontend.check);
        yield* Effect.sync(() => {
          host.store.dump('state.json', state);
          host.events.trim();
        });
        yield* guarded(host, 'job logs', pruneLogs);
      });

      // The schedules follow the cluster: synced again only when the part they follow changed.
      let scheduled = '';
      const syncSchedules = Effect.gen(function* syncing() {
        const key = yield* Effect.try({ try: () => scheduleKey(host.cluster()), catch: failing('schedules') });
        if (key === scheduled) return;
        yield* jobs.sync.pipe(Effect.mapError(failing('schedules')));
        scheduled = key;
      });

      const every = (ms: number, step: Effect.Effect<void>) =>
        step.pipe(Effect.andThen(Effect.sleep(ms)), Effect.forever);

      return {
        // checks in the background (docker is slow), requests every second
        watch: Effect.all(
          [
            every(CHECK_EVERY_MS, checkOnce.pipe(Effect.andThen(guarded(host, 'schedules', syncSchedules)))),
            every(REQUEST_POLL_MS, guarded(host, 'agent requests', requests.intake(queueRequest))),
            // its own pace: under memory pressure the container checks above slow down, and this must not
            every(ALERTS_EVERY_MS, guarded(host, 'alerts', alerts.check)),
          ],
          { concurrency: 'unbounded', discard: true },
        ),
      };
    });
  }

  static layer(queues: Queues, queueRequest: QueueRequest) {
    return Layer.effect(this, this.make(queues, queueRequest));
  }
}
