// A docker.sock proxy that starts the agent's Docker engine on first use and stops it after DOCKER_IDLE_MINUTES
// without clients or running containers.
import { existsSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { chmod, unlink } from '@agentlab/platform/files/fs';
import { logger } from '@agentlab/platform/log';
import { MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { Context, Deferred, Effect, Layer, Queue, type Scope } from 'effect';
import type { ToolboxFailed } from './errors.ts';
import { ToolboxExecService } from './exec.service.ts';
import { defaults, type Options } from './utils/docker.ts';
import { SUPERVISOR } from './utils/exec.ts';
import { failed } from './utils/failed.ts';

const log = logger('docker-proxy');

const engineUp = (path: string): Effect.Effect<boolean> =>
  Effect.callback<boolean>((resume) => {
    const probe = connect(path);
    probe.once('connect', () => {
      probe.destroy();
      resume(Effect.succeed(true));
    });
    probe.once('error', () => {
      resume(Effect.succeed(false));
    });
    return Effect.sync(() => {
      probe.destroy();
    });
  });

export class ToolboxDockerService extends Context.Service<
  ToolboxDockerService,
  {
    readonly state: { clients: number; lastUsed: number };
    // Starts the engine unless it is up; one start for every client that arrives meanwhile.
    readonly ensureEngine: Effect.Effect<void, ToolboxFailed>;
    // One client: bytes both ways, each side's end passed on (docker attach and exec half-close).
    readonly handle: (client: Socket) => Effect.Effect<void>;
    // Stops the engine when nothing used it for the idle time and no container runs.
    readonly stopIfIdle: (now?: number) => Effect.Effect<boolean, ToolboxFailed>;
    // The proxy's socket, listening until the scope closes.
    readonly listen: Effect.Effect<Server, ToolboxFailed, Scope.Scope>;
    // Listens, and stops idle engines every minute, for as long as it runs.
    readonly serve: Effect.Effect<never, ToolboxFailed>;
  }
>()('agentlab/toolbox/ToolboxDockerService') {
  static make(options?: Options) {
    return Effect.gen(function* make() {
      const exec = yield* ToolboxExecService;
      const o = options ?? defaults();
      const state = { clients: 0, lastUsed: Date.now() };
      let starting: Deferred.Deferred<boolean, ToolboxFailed> | null = null;

      const supervise = (action: 'start' | 'stop') => exec.run([...SUPERVISOR, action, 'dockerd']);

      const start = Effect.gen(function* starting_() {
        if (yield* engineUp(o.engine)) return;
        log.info('client connected, starting the Docker engine');
        yield* supervise('start');
        const deadline = Date.now() + o.startWaitMs;
        while (Date.now() < deadline) {
          if (yield* engineUp(o.engine)) {
            log.info('Docker engine ready');
            return;
          }
          yield* Effect.sleep(500);
        }
        log.warn(`Docker engine did not come up within ${o.startWaitMs / SECOND_MS} s (see ~/logs/dockerd.log)`);
      });

      const ensureEngine = Effect.gen(function* ensuring() {
        if (starting) {
          yield* Deferred.await(starting);
          return;
        }
        const shared = yield* Deferred.make<boolean, ToolboxFailed>();
        starting = shared;
        const exit = yield* Effect.exit(Effect.as(start, true));
        starting = null;
        yield* Deferred.done(shared, exit);
        yield* exit;
      });

      const handle = (client: Socket) =>
        Effect.gen(function* handling() {
          state.clients += 1;
          client.pause();
          yield* ensureEngine.pipe(
            Effect.catchTag('ToolboxFailed', (error) =>
              Effect.sync(() => {
                log.error('could not start the Docker engine:', error);
              }),
            ),
          );
          yield* Effect.sync(() => {
            const engine = connect({ path: o.engine, allowHalfOpen: true });
            let closed = 0;
            const close = (): void => {
              closed += 1;
              if (closed === 2) {
                state.clients -= 1;
                state.lastUsed = Date.now();
              }
            };
            engine.on('error', (error) => {
              log.warn(`could not reach the Docker engine: ${error.message}`);
              client.destroy();
            });
            client.on('error', () => {
              engine.destroy();
            });
            engine.once('close', close);
            client.once('close', close);
            client.pipe(engine);
            engine.pipe(client);
            client.resume();
          });
        });

      const stopIfIdle = (now = Date.now()) =>
        Effect.gen(function* stopping() {
          if (state.clients || now - state.lastUsed < o.idleMs || !(yield* engineUp(o.engine))) return false;
          const ps = yield* exec.run(['docker', '-H', `unix://${o.engine}`, 'ps', '-q']);
          if (ps.code !== 0 || ps.stdout.trim()) return false;
          log.info(
            `no clients or running containers for ${Math.floor(o.idleMs / MINUTE_MS)} min, stopping the Docker engine`,
          );
          yield* supervise('stop');
          return true;
        });

      const listen = Effect.acquireRelease(
        Effect.gen(function* listening() {
          if (existsSync(o.socket)) yield* unlink(o.socket).pipe(Effect.mapError(failed('docker proxy')));
          // each client that connects is handed to a fiber of its own, which outlives the one that accepted it
          const arrived = yield* Queue.unbounded<Socket>();
          const server = yield* Effect.try({
            try: () =>
              createServer({ allowHalfOpen: true, pauseOnConnect: true }, (client) => {
                Queue.offerUnsafe(arrived, client);
              }),
            catch: failed('docker proxy'),
          });
          yield* Queue.take(arrived).pipe(
            Effect.flatMap((client) => Effect.forkDetach(handle(client))),
            Effect.forever,
            Effect.forkScoped,
          );
          yield* Effect.callback<boolean, ToolboxFailed>((resume) => {
            server.once('error', (error) => {
              resume(Effect.fail(failed('docker proxy')(error)));
            });
            server.listen(o.socket, () => {
              resume(Effect.succeed(true));
            });
          });
          yield* chmod(o.socket, 0o600).pipe(Effect.mapError(failed('docker proxy')));
          log.info(
            `listening on ${o.socket}; engine starts on first use, stops after ${Math.floor(o.idleMs / MINUTE_MS)} idle min`,
          );
          return server;
        }),
        (server) =>
          Effect.sync(() => {
            server.close();
          }),
      );

      const serve = Effect.scoped(
        Effect.gen(function* serving() {
          yield* listen;
          yield* Effect.forkScoped(
            Effect.forever(Effect.sleep(60_000).pipe(Effect.andThen(Effect.ignore(stopIfIdle())))),
          );
          return yield* Effect.never;
        }),
      );

      return { state, ensureEngine, handle, stopIfIdle, listen, serve };
    });
  }

  static layer(options?: Options): Layer.Layer<ToolboxDockerService, never, ToolboxExecService> {
    return Layer.effect(ToolboxDockerService, ToolboxDockerService.make(options));
  }
}
