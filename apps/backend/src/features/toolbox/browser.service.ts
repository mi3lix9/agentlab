// A lazy stand-in for Playwright MCP: it answers the handshake and the tool list from a cache, and starts the real
// server (and its browser) only on the first browser call; an idle real server is stopped after
// BROWSER_MCP_IDLE_MINUTES. A chat whose profile is already in use by another chat's browser gets a private window.
import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeJsonAtomicEffect } from '@agentlab/platform/files';
import { mkdir } from '@agentlab/platform/files/fs';
import { writeOut } from '@agentlab/platform/io/stdio';
import { errorText } from '@agentlab/platform/utils/text';
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import { Context, Effect, Layer, Semaphore, Stream } from 'effect';
import { ToolboxFailed } from './errors.ts';
import {
  defaults,
  DEFAULT_INIT,
  isMessage,
  OWN_TIMEOUT_MS,
  type Handshake,
  type Message,
  type Options,
} from './utils/browser.ts';
import { failed } from './utils/failed.ts';

const browserFailed = (why: string) => new ToolboxFailed({ step: 'browser', why });

export class ToolboxBrowserService extends Context.Service<
  ToolboxBrowserService,
  {
    readonly running: Effect.Effect<boolean>;
    // One line from the client; an error answers its request instead of ending the session.
    readonly line: (line: string) => Effect.Effect<void>;
    // Starts the real server unless it runs -> its initialize answer (null when it already ran).
    readonly ensureReal: Effect.Effect<Message | null, ToolboxFailed>;
    readonly stopReal: (why: string) => Effect.Effect<void>;
    readonly stopIfIdle: (now?: number) => Effect.Effect<void>;
    // Serves the client's session on `input` (stdin) until it ends.
    readonly serve: (input?: AsyncIterable<Uint8Array>) => Effect.Effect<void, ToolboxFailed>;
  }
>()('agentlab/toolbox/ToolboxBrowserService') {
  static make(options?: Options) {
    return Effect.gen(function* make() {
      const o = options ?? defaults(writeOut);
      let real: ChildProcess | null = null;
      let clientInit: Message | null = null; // replayed to each real server
      let lastUse = Date.now();
      // our own requests to the real server, waiting for its answer
      const own = new Map<string, { answer: (msg: Message) => void; fail: (error: ToolboxFailed) => void }>();
      const lock = yield* Semaphore.make(1); // starting and stopping the real server never interleave

      // A file log on purpose, not evlog: this is a stdio MCP server, so nothing may reach stderr, which is the agent's pipe.
      const logNow = (msg: string): void => {
        const at = new Date().toISOString().replace('T', ' ').slice(0, 19);
        try {
          appendFileSync(o.logFile, `${at} [${process.pid}] ${msg}\n`);
        } catch {
          // no log folder: the tool works without one
        }
      };
      const log = (msg: string) =>
        Effect.sync(() => {
          logNow(msg);
        });

      const isRunning = (): boolean => real?.exitCode === null && real.signalCode === null;
      const toClient = (msg: Message): void => {
        o.write(`${JSON.stringify(msg)}\n`);
      };
      const toReal = (msg: Message): void => {
        real?.stdin?.write(`${JSON.stringify(msg)}\n`);
      };

      const playwrightVersion = (): string => {
        try {
          const root = dirname(realpathSync(o.command[0] ?? ''));
          const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: unknown };
          return typeof pkg.version === 'string' ? pkg.version : '?';
        } catch {
          return '?';
        }
      };

      const profileInUse = (): boolean => {
        try {
          const pid = Number(readlinkSync(join(o.profile, 'SingletonLock')).split('-').at(-1));
          if (!Number.isInteger(pid) || pid <= 0) return false;
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };

      // Isolated mode refuses a userDataDir, so it gets a copy of the config without one.
      const isolatedCommand = Effect.gen(function* isolating() {
        const config = yield* Effect.try({
          try: () => JSON.parse(readFileSync(o.config, 'utf8')) as Message,
          catch: failed('browser'),
        });
        if (isMessage(config['browser'])) delete config['browser']['userDataDir'];
        const path = join(o.cacheDir, 'isolated-config.json');
        yield* Effect.try({
          try: () => {
            mkdirSync(o.cacheDir, { recursive: true });
          },
          catch: failed('browser'),
        });
        yield* writeJsonAtomicEffect(path, config).pipe(Effect.mapError(failed('browser')));
        return [...o.command, '--config', path, '--isolated'];
      });

      const readReal = (proc: ChildProcess): void => {
        let buffered = '';
        proc.stdout?.setEncoding('utf8');
        proc.stdout?.on('data', (chunk: string) => {
          buffered += chunk;
          let newline = buffered.indexOf('\n');
          while (newline >= 0) {
            const line = buffered.slice(0, newline);
            buffered = buffered.slice(newline + 1);
            newline = buffered.indexOf('\n');
            let msg: unknown;
            try {
              msg = JSON.parse(line);
            } catch {
              continue;
            }
            if (!isMessage(msg)) continue;
            const pending = 'result' in msg || 'error' in msg ? own.get(String(msg['id'])) : undefined;
            if (pending) pending.answer(msg);
            else toClient(msg);
          }
        });
        const gone = (why: string): void => {
          for (const pending of own.values()) pending.fail(browserFailed(why));
        };
        // a write to a server that just died must not end the session; its exit answers what was waiting
        proc.stdin?.on('error', (error) => {
          logNow(`Playwright MCP's input closed: ${error.message}`);
        });
        proc.on('error', (error) => {
          logNow(`could not start Playwright MCP: ${error.message}`);
          if (real === proc) real = null; // the next browser call tries again
          gone(`Playwright MCP could not start: ${error.message}`);
        });
        proc.on('exit', () => {
          logNow('real server exited');
          gone('Playwright MCP exited');
        });
      };

      const ownRequest = (method: string, params: unknown, timeoutMs = OWN_TIMEOUT_MS) => {
        const id = `lazy-${method}-${Date.now()}`;
        return Effect.callback<Message, ToolboxFailed>((resume) => {
          own.set(id, {
            answer: (msg) => {
              own.delete(id);
              resume(Effect.succeed(msg));
            },
            fail: (error) => {
              own.delete(id);
              resume(Effect.fail(error));
            },
          });
          toReal({ jsonrpc: '2.0', id, method, params });
          return Effect.sync(() => {
            own.delete(id);
          });
        }).pipe(
          Effect.timeoutOrElse({
            duration: timeoutMs,
            orElse: () => Effect.fail(browserFailed(`Playwright MCP did not answer ${method}`)),
          }),
        );
      };

      const ensureRealNow = Effect.gen(function* ensuring() {
        if (isRunning()) return null;
        let command = [...o.command, '--config', o.config];
        if (profileInUse()) {
          command = yield* isolatedCommand;
          yield* log('profile in use by another thread: this thread gets a private window');
        }
        const [bin = '', ...args] = command;
        const proc = yield* Effect.try({
          try: () => spawn(bin, args, { stdio: ['pipe', 'pipe', 'ignore'], detached: true }), // its own process group
          catch: failed('browser'),
        });
        real = proc;
        readReal(proc);
        const result = yield* ownRequest('initialize', clientInit ?? DEFAULT_INIT);
        toReal({ jsonrpc: '2.0', method: 'notifications/initialized' });
        yield* log(
          `started Playwright MCP ${playwrightVersion()} (pid ${proc.pid ?? '?'})` +
            (command.includes('--isolated') ? ' isolated' : ''),
        );
        return result;
      });
      const ensureReal = lock.withPermits(1)(ensureRealNow);

      const stopRealNow = (why: string) =>
        Effect.gen(function* stopping() {
          const proc = real;
          if (proc && isRunning() && proc.pid) {
            const pid = proc.pid;
            const exited = new Promise<void>((resolve) =>
              proc.once('exit', () => {
                resolve();
              }),
            );
            yield* Effect.gen(function* ending() {
              yield* Effect.try(() => process.kill(-pid, 'SIGTERM'));
              const ended = yield* Effect.promise(() => exited).pipe(
                Effect.as(true),
                Effect.timeoutOrElse({ duration: 10_000, orElse: () => Effect.succeed(false) }),
              );
              if (!ended) yield* Effect.try(() => process.kill(-pid, 'SIGKILL'));
            }).pipe(Effect.ignore); // its group is already gone
            yield* log(`stopped Playwright MCP (${why})`);
          }
          real = null;
        });
      const stopReal = (why: string) => lock.withPermits(1)(stopRealNow(why));

      const configMtime = (): number => statSync(o.config).mtimeMs;

      // The cached initialize result and tool list for this Playwright MCP version and config.
      const handshake = Effect.gen(function* shaking() {
        const cache = join(o.cacheDir, 'handshake.json');
        try {
          const cached = JSON.parse(readFileSync(cache, 'utf8')) as Partial<Handshake>;
          const mtime = cached.config_mtime;
          // the mtime is kept to the microsecond: equal to the millisecond is the same
          if (
            cached.version === playwrightVersion() &&
            typeof mtime === 'number' &&
            Math.abs(mtime - configMtime()) < 1 &&
            isMessage(cached.init) &&
            isMessage(cached.tools)
          ) {
            return cached as Handshake;
          }
        } catch {
          // no cache yet, or a broken one
        }
        const startedHere = !isRunning();
        const init = yield* ensureReal;
        const tools = yield* ownRequest('tools/list', {});
        if (startedHere) yield* stopReal('only needed for the tool list');
        const fresh: Handshake = {
          version: playwrightVersion(),
          config_mtime: yield* Effect.try({ try: configMtime, catch: failed('browser') }),
          init: isMessage(init?.['result']) ? init['result'] : {},
          tools: isMessage(tools['result']) ? tools['result'] : { tools: [] },
        };
        yield* mkdir(o.cacheDir, { recursive: true }).pipe(Effect.mapError(failed('browser')));
        yield* writeJsonAtomicEffect(cache, fresh).pipe(Effect.mapError(failed('browser')));
        yield* log('cached the tool list');
        return fresh;
      });

      const stopIfIdle = (now = Date.now()) =>
        Effect.suspend(() =>
          isRunning() && now - lastUse > o.idleMs
            ? stopReal(`idle ${Math.floor(o.idleMs / MINUTE_MS)} min`)
            : Effect.void,
        );

      const dispatch = (msg: Message) =>
        Effect.gen(function* dispatching() {
          const method = msg['method'];
          const id = msg['id'];
          if (method === 'initialize') {
            clientInit = isMessage(msg['params']) ? msg['params'] : {};
            const result: Message = { ...(yield* handshake).init };
            result['protocolVersion'] = clientInit['protocolVersion'] ?? result['protocolVersion'];
            toClient({ jsonrpc: '2.0', id, result });
          } else if (method === 'notifications/initialized') {
            // the real server gets its own when it starts
          } else if (method === 'tools/list' && !isRunning()) {
            toClient({ jsonrpc: '2.0', id, result: (yield* handshake).tools });
          } else if (method === 'ping' && !isRunning()) {
            toClient({ jsonrpc: '2.0', id, result: {} });
          } else if (method === undefined && !isRunning()) {
            // a reply to a request from a real server that's gone
          } else {
            lastUse = Date.now();
            if (method === 'tools/call' || isRunning()) {
              yield* ensureReal;
              toReal(msg);
            } else if (id !== undefined && id !== null) {
              toClient({ jsonrpc: '2.0', id, result: {} });
            }
          }
        });

      const line = (text: string) =>
        Effect.gen(function* handling() {
          let msg: unknown;
          try {
            msg = JSON.parse(text);
          } catch {
            return;
          }
          if (!isMessage(msg)) return;
          const answer = (why: string) =>
            Effect.gen(function* answering() {
              yield* log(`error on ${String(msg['method'])}: ${why}`);
              if (msg['id'] !== undefined && msg['id'] !== null) {
                toClient({ jsonrpc: '2.0', id: msg['id'], error: { code: -32603, message: `browser tool: ${why}` } });
              }
            });
          yield* dispatch(msg).pipe(
            Effect.catchTag('ToolboxFailed', (error) => answer(error.why)),
            Effect.catchDefect((defect) => answer(errorText(defect))),
          );
        });

      const serve = (input: AsyncIterable<Uint8Array> = Bun.stdin.stream()) =>
        Effect.gen(function* serving() {
          yield* Effect.forkScoped(Effect.forever(Effect.sleep(30_000).pipe(Effect.andThen(stopIfIdle()))));
          const decoder = new TextDecoder();
          let buffered = '';
          yield* Stream.fromAsyncIterable(input, failed('browser')).pipe(
            Stream.runForEach((chunk) =>
              Effect.gen(function* reading() {
                buffered += decoder.decode(chunk, { stream: true });
                let newline = buffered.indexOf('\n');
                while (newline >= 0) {
                  yield* line(buffered.slice(0, newline));
                  buffered = buffered.slice(newline + 1);
                  newline = buffered.indexOf('\n');
                }
              }),
            ),
          );
          yield* stopReal('session ended');
        }).pipe(Effect.scoped);

      return { running: Effect.sync(isRunning), line, ensureReal, stopReal, stopIfIdle, serve };
    });
  }

  static layer(options?: Options): Layer.Layer<ToolboxBrowserService> {
    return Layer.effect(ToolboxBrowserService, ToolboxBrowserService.make(options));
  }
}
