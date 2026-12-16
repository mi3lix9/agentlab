// The agent-worker program: this agent's background work for its tools, as jobs in the agent's own queue (Valkey on
// /run/agent/queue.sock): keeping the tools and T3 current (`tools-update`) and stopping idle orphans (`janitor`).
import { homedir } from 'node:os';
import { runMain } from '@agentlab/platform/io/main';
import { connection, stopWorkers } from '@agentlab/platform/queue';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { Log } from '@/core/log.ts';
import { CHECK_EVERY_MS, CleanupAgentJobs, CleanupOrphansService, JANITOR_EVERY_MS } from '@/features/cleanup/index.ts';
import { ToolboxExecService, ToolboxLayer, ToolboxMigrateService, ToolboxService } from '@/features/toolbox/index.ts';

const program = Effect.gen(function* working() {
  const log = yield* Log;
  const migrating = yield* ToolboxMigrateService;
  const jobs = yield* CleanupAgentJobs;
  yield* migrating.migrate(homedir());
  const services = yield* Effect.acquireRelease(
    Effect.sync(() =>
      ManagedRuntime.make(
        Layer.mergeAll(ToolboxLayer, CleanupOrphansService.layer.pipe(Layer.provide(ToolboxExecService.layer))),
      ),
    ),
    (runtime) => Effect.promise(() => runtime.dispose()),
  );
  const { queue, worker } = yield* jobs.start(connection(), {
    check: () => services.runPromise(Effect.flatMap(Effect.service(ToolboxService), (t) => t.update)),
    look: () =>
      services.runPromise(
        Effect.flatMap(Effect.service(CleanupOrphansService), (o) => Effect.map(o.look, (stopped) => ({ stopped }))),
      ),
  });
  yield* Effect.addFinalizer(() => Effect.promise(() => stopWorkers([worker]).then(() => queue.close())));
  log.info(`started: tools every ${CHECK_EVERY_MS / 60_000} min, janitor every ${JANITOR_EVERY_MS / 1000} s`);
  return yield* Effect.never;
});

runMain(
  Effect.scoped(program).pipe(
    Effect.provide(Layer.mergeAll(Log.layer('agent-worker'), CleanupAgentJobs.layer, ToolboxMigrateService.layer)),
  ),
);
