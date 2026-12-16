// The host program, one per unit: `watch` (the sensing loops, the host queue's workers and the host API for the hub),
// `throttle` (the heavy-job broker), `scan` (the storage breakdown) and `budget` (the disk budget's measurement), each
// run in a unit of its own by the watcher, `janitor`, `deps-upgrade` and `t3-frontend-build` (each
// chore's work, in a process its job starts, ending with its result line) and `janitor --dry` (what a cleanup would remove, for a person at the terminal or the hub's preview).
import { join } from 'node:path';
import { CallError } from '@agentlab/core/rpc';
import { errorText } from '@agentlab/core/text-rules';
import { runMain } from '@agentlab/platform/io/main';
import type { Logger } from '@agentlab/platform/log';
import { connection, queueOf, recoverStalled, stopWorkers, workerOf } from '@agentlab/platform/queue';
import { serveJobs } from '@agentlab/platform/queue/fastify';
import { refuse, useContracts } from '@agentlab/platform/rpc/fastify';
import type { Worker } from 'bullmq';
import { Cause, Effect, Exit, Fiber, Layer, ManagedRuntime, type Scope } from 'effect';
import Fastify, { type FastifyInstance } from 'fastify';
import { Config, type ConfigApi } from '@/core/config.ts';
import { whyOf } from '@/core/errors.ts';
import { HostApi } from '@/core/host-api.ts';
import { HostContext, type Enqueue, type Host } from '@/core/host-context.ts';
import { Http } from '@/core/http.ts';
import { Log } from '@/core/log.ts';
import { run } from '@/core/run.ts';
import { Runner } from '@/core/runner.ts';
import {
  AGENTCTL,
  CLUSTER_PATH,
  CURRENT_RELEASE,
  dataFallback,
  HOST_VALKEY,
  pathsOf,
  QUEUE_SOCKET,
  SECRETS_MAP,
} from '@/core/utils/host-settings.ts';
import type { HostAnswer, HostRoute } from '@/core/utils/host-routes.ts';
import { watchStore } from '@/core/watch-folder.ts';
import { WatchMigrate } from '@/core/watch-migrate.ts';
import { AlertsApplierController, AlertsLayer, type AlertsApplierService } from '@/features/alerts/index.ts';
import { CleanupController, CleanupLayer, CleanupService } from '@/features/cleanup/index.ts';
import { CompanionsRequestsService, type QueueRequest } from '@/features/companions/index.ts';
import { DeploysApplierController, DeploysApplierService } from '@/features/deploys/index.ts';
import { DepsLayer, DepsService, SOURCES } from '@/features/deps/index.ts';
import { EventsApplierController, EventsLayer, eventSink, EventsService } from '@/features/events/index.ts';
import {
  CHORES,
  CONCURRENCY,
  DEFS,
  enqueueOf,
  FAILED,
  handlers,
  HOST,
  JobsApplierController,
  JobsApplierService,
  JobsLoopService,
  JobsMigrateService,
  NETWORK,
  QUEUES,
  REQUESTS,
  RESULT,
  STEP,
  type HostQueues as Queues,
} from '@/features/jobs/index.ts';
import { SecretsApplierService } from '@/features/secrets/index.ts';
import { StacksApplierController, StacksApplierService } from '@/features/stacks/index.ts';
import { StorageApplierController, StorageApplierService } from '@/features/storage/index.ts';
import { T3FrontendApplierController, T3FrontendBuildService, T3FrontendLayer } from '@/features/t3-frontend/index.ts';
import { ThrottleService } from '@/features/throttle/index.ts';

export type HostServices =
  | AlertsApplierService
  | AlertsApplierController
  | CleanupService
  | CleanupController
  | DeploysApplierService
  | DeploysApplierController
  | CompanionsRequestsService
  | DepsService
  | EventsService
  | EventsApplierController
  | SecretsApplierService
  | StacksApplierService
  | StacksApplierController
  | StorageApplierService
  | StorageApplierController
  | T3FrontendApplierController
  | T3FrontendBuildService
  | ThrottleService;

export type WatchServices = HostServices | JobsApplierService | JobsApplierController | JobsLoopService;

// The host's services, provided once per program over its Host: every feature's layer, merged, and the controllers of
// the host API over them. The runtime made from these is what the API's routes and the loops run their effects on.
function hostLayer(host: Host): Layer.Layer<HostServices> {
  const services = Layer.mergeAll(
    AlertsLayer,
    CleanupLayer,
    DeploysApplierService.layer,
    CompanionsRequestsService.layer,
    DepsLayer,
    SecretsApplierService.layer,
    StacksApplierService.layer,
    StorageApplierService.layer,
    T3FrontendLayer,
    ThrottleService.layer,
    EventsLayer(host.paths.watch),
  );
  const controllers = Layer.mergeAll(
    AlertsApplierController.layer,
    CleanupController.layer,
    DeploysApplierController.layer,
    EventsApplierController.layer,
    StacksApplierController.layer,
    StorageApplierController.layer,
  );
  return controllers.pipe(Layer.provideMerge(services), Layer.provide(HostContext.layer(host)));
}

export function hostRuntime(host: Host): ManagedRuntime.ManagedRuntime<HostServices, never> {
  return ManagedRuntime.make(hostLayer(host));
}

// The watcher's: the host's services, the schedules and the sensing loops, over the host queue.
export function watchRuntime(
  host: Host,
  queues: Queues,
  queueRequest: QueueRequest,
): ManagedRuntime.ManagedRuntime<WatchServices, never> {
  const context = HostContext.layer(host);
  const base = Layer.mergeAll(hostLayer(host), JobsApplierService.layer(queues).pipe(Layer.provide(context)));
  const loop = JobsLoopService.layer(queues, queueRequest).pipe(Layer.provide(context), Layer.provideMerge(base));
  return ManagedRuntime.make(JobsApplierController.layer.pipe(Layer.provide(context), Layer.provideMerge(loop)));
}

// Every route of the host API, from the controllers of the features that own them.
const hostRoutes = Effect.gen(function* routing() {
  const controllers = yield* Effect.all([
    AlertsApplierController,
    CleanupController,
    DeploysApplierController,
    EventsApplierController,
    JobsApplierController,
    StacksApplierController,
    StorageApplierController,
    T3FrontendApplierController,
  ]);
  return controllers.flatMap((c): readonly HostRoute[] => c.routes);
});

// The host API for the hub: contracts/host.ts and the jobs API of the host's queues. A route's effect runs on the
// host's runtime; what fails is said as a 502, a refusal it fails with as its own status, and what throws unexpectedly
// stays the contracts' 500.
export const hostApp = (
  queues: Queues,
  services: ManagedRuntime.ManagedRuntime<WatchServices, never>,
): Effect.Effect<FastifyInstance> =>
  Effect.gen(function* serving() {
    const routes = yield* Effect.promise(() => services.runPromise(hostRoutes));
    const server = Fastify({ logger: false });
    useContracts(server);
    serveJobs(server, Object.values(queues), DEFS);
    const answer: HostAnswer = async (work) => {
      const exit = await services.runPromiseExit(work);
      if (Exit.isSuccess(exit)) return exit.value;
      const error = Cause.squash(exit.cause);
      if (!Cause.hasFails(exit.cause)) throw error;
      throw error instanceof CallError ? error : refuse(502, whyOf(error));
    };
    for (const route of routes) route.mount(server, answer);
    return server;
  });

// How what takes a Promise or answers at once (a job's handler, the activity log's calls) runs an Effect.
const runner = Runner.make(Effect);

function hostOf(config: ConfigApi, log: Logger, enqueue: Enqueue): Host {
  const paths = pathsOf(config.cluster().data || dataFallback());
  const converted = Effect.runSync(WatchMigrate.make().migrate(paths.watch));
  if (converted.length) log.info(`the watcher's files now hold epoch ms: ${converted.join(', ')}`);
  const events = Effect.runSync(Effect.service(EventsService).pipe(Effect.provide(EventsLayer(paths.watch))));
  return {
    paths,
    store: watchStore(paths.watch),
    events: eventSink(events, runner),
    cluster: () => config.cluster(),
    run,
    log,
    agentctl: AGENTCTL,
    secretsMap: SECRETS_MAP,
    enqueue,
  };
}

// Work that needs no queue (scan, janitor --dry) refuses to add any.
const NO_QUEUE: Enqueue = {
  manage: () => Promise.reject(new Error('no queue here')),
  convert: () => Promise.reject(new Error('no queue here')),
  janitor: () => Promise.reject(new Error('no queue here')),
  t3Frontend: () => Promise.reject(new Error('no queue here')),
  joinNetworks: () => Promise.reject(new Error('no queue here')),
};

// The host of a program that needs no queue, once cluster.json is readable: a host service waits for it rather than
// crash-loops.
const hostWithoutQueue = Effect.gen(function* quietHost() {
  const [log, config] = [yield* Log, yield* Config];
  yield* config.ready;
  return hostOf(config, log, NO_QUEUE);
});

const mainWatch = Effect.gen(function* watching() {
  const [log, config] = [yield* Log, yield* Config];
  yield* config.ready;
  const conn = connection(QUEUE_SOCKET);
  const queues: Queues = {
    [HOST]: queueOf(HOST, conn),
    [REQUESTS]: queueOf(REQUESTS, conn),
    [CHORES]: queueOf(CHORES, conn),
    [NETWORK]: queueOf(NETWORK, conn),
  };
  const enqueue = enqueueOf(queues);
  const host = hostOf(config, log, enqueue);
  const migrating = yield* JobsMigrateService.make.pipe(Effect.provide(HostContext.layer(host)));
  const ran = yield* migrating.migrate({ hostQueue: queues[HOST], request: enqueue.request });
  if (ran.length) log.info(`carried over from the Python watcher: ${ran.join(', ')}`);
  const services = watchRuntime(host, queues, enqueue.request);
  const all = handlers(host, {}, runner);
  const workers: Worker[] = QUEUES.map((name) =>
    workerOf(
      name,
      all.filter((h) => h.def.queue === name),
      conn,
      { concurrency: CONCURRENCY[name] },
    ),
  );
  for (const w of workers) {
    w.on('failed', (job, error) => {
      log.error(`${w.name} ${job?.name ?? '?'} ${job?.id ?? ''} failed: ${error.message}`);
    });
  }
  for (const q of Object.values(queues)) {
    const ids = yield* Effect.promise(() => recoverStalled(q)); // each re-attaches to its agentctl run, or runs again
    if (ids.length) log.info(`stopped by a restart, back in line: ${ids.join(', ')}`);
  }
  const server = yield* hostApp(queues, services);
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      // a job's agentctl runs on in its own unit: its job goes back in line and the next start re-attaches to it
      await stopWorkers(workers);
      await server.close();
      await services.dispose();
    }),
  );
  yield* (yield* HostApi).bind(host.paths, server);
  log.info(`watching; host API on ${host.paths.socket}`);
  // the loops run until the watcher's scope closes, which interrupts them first
  const loops = services.runFork(Effect.flatMap(Effect.service(JobsLoopService), (loop) => loop.watch));
  yield* Effect.addFinalizer(() => Fiber.interrupt(loops));
  yield* Fiber.join(loops);
});

const mainThrottle = Effect.gen(function* throttling() {
  const host = yield* hostWithoutQueue;
  const services = hostRuntime(host);
  // the broker serves until the unit's scope closes, which interrupts it
  const serving = services.runFork(Effect.flatMap(Effect.service(ThrottleService), (t) => t.serve));
  yield* Effect.addFinalizer(() => Fiber.interrupt(serving));
  yield* Fiber.join(serving);
});

const stdoutLine = (text: string): void => {
  process.stdout.write(`${text}\n`);
};

// One unit's program on its own log (named after it) and its Http, Config and Scope.
const inUnit = <A, E>(
  name: string,
  work: Effect.Effect<A, E, Log | Config | Http | HostApi | Scope.Scope>,
  quiet = false,
) => {
  const log = Log.layer(name, { quietInTerminal: quiet });
  const http = Http.layer;
  const services = Layer.mergeAll(
    log,
    http,
    HostApi.layer.pipe(Layer.provide(http)),
    Config.layer(CLUSTER_PATH).pipe(Layer.provide(log)),
  );
  return Effect.scoped(work).pipe(Effect.provide(services));
};

const usage = Effect.sync(() => {
  process.stderr.write(
    'usage: host watch | throttle | scan | budget | janitor [--dry] [--why <reason>] | deps-upgrade | t3-frontend-build\n',
  );
  return 2;
});

// What each command does, as the exit code it ends with.
function main(argv: string[]): Effect.Effect<number, unknown> {
  const [command, ...rest] = argv;
  switch (command) {
    case 'watch':
      return inUnit('host-watch', mainWatch).pipe(Effect.as(0));
    case 'throttle':
      return inUnit('host-throttle', mainThrottle).pipe(Effect.as(0));
    case 'scan':
      return inUnit(
        'host-scan',
        Effect.gen(function* scanning() {
          const services = hostRuntime(yield* hostWithoutQueue);
          yield* Effect.promise(() =>
            services.runPromise(Effect.flatMap(Effect.service(StorageApplierService), (s) => s.scan)),
          );
        }),
        true,
      ).pipe(Effect.as(0));
    case 'budget':
      return inUnit(
        'host-budget',
        Effect.gen(function* budgeting() {
          const services = hostRuntime(yield* hostWithoutQueue);
          yield* Effect.promise(() =>
            services.runPromise(Effect.flatMap(Effect.service(StorageApplierService), (s) => s.budget)),
          );
        }),
        true,
      ).pipe(Effect.as(0));
    case 'janitor': {
      const dry = rest[0] === '--dry';
      const [flag, why, ...extra] = dry ? rest.slice(1) : rest;
      if (extra.length || (flag !== undefined && (flag !== '--why' || !why))) return usage;
      return inUnit(
        'host-janitor',
        Effect.gen(function* cleaning() {
          const services = hostRuntime(yield* hostWithoutQueue);
          const done = yield* Effect.promise(() =>
            services.runPromise(
              Effect.flatMap(Effect.service(CleanupService), (c) =>
                c.run(dry, why, (text) => {
                  stdoutLine(`${STEP}${text}`);
                }),
              ),
            ),
          );
          stdoutLine(done.report.join('\n'));
          stdoutLine(`${RESULT}${JSON.stringify({ report: done.report, freed: done.freed })}`);
        }),
        true,
      ).pipe(Effect.as(0));
    }
    case 'deps-upgrade': {
      if (rest.length) return usage;
      return inUnit(
        'host-deps',
        Effect.gen(function* upgrading() {
          const host = yield* hostWithoutQueue;
          const env = {
            release: CURRENT_RELEASE,
            dir: join(host.paths.state, 'deps'),
            sources: SOURCES,
            bun: process.execPath,
            valkey: HOST_VALKEY,
            step: (text: string): void => {
              stdoutLine(`${STEP}${text}`);
            },
          };
          const advanced = yield* Effect.promise(() =>
            hostRuntime(host).runPromise(Effect.flatMap(Effect.service(DepsService), (d) => d.upgrade(env))),
          );
          stdoutLine(`${RESULT}${JSON.stringify(advanced)}`);
        }),
        true,
      ).pipe(Effect.as(0));
    }
    case 't3-frontend-build': {
      if (rest.length) return usage;
      return inUnit(
        'host-t3-frontend',
        Effect.gen(function* building() {
          const services = hostRuntime(yield* hostWithoutQueue);
          const built = yield* Effect.promise(() =>
            services.runPromise(
              Effect.flatMap(Effect.service(T3FrontendBuildService), (b) =>
                b.build((text) => {
                  stdoutLine(`${STEP}${text}`);
                }),
              ),
            ),
          );
          stdoutLine(`${RESULT}${JSON.stringify(built)}`);
        }),
        true,
      ).pipe(Effect.as(0));
    }
    case undefined:
    default:
      return usage;
  }
}

if (import.meta.main) {
  runMain(
    main(process.argv.slice(2)).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
        // a chore's job reads why from this line (jobs/worker.ts), never from Bun's crash report
        const error = Cause.squash(cause);
        process.stderr.write(`${FAILED}${errorText(error).replaceAll('\n', ' ')}\n`);
        if (error instanceof Error && error.stack) process.stderr.write(`${error.stack}\n`);
        return Effect.succeed(1);
      }),
      Effect.flatMap((code) => (code === 0 ? Effect.void : Effect.sync(() => process.exit(code)))),
    ),
  );
}
