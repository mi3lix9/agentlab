// Code mode's service (supervisord's `code-mode`, running only while the owner has it on; codemode.ts switches it):
// one pctx for the whole agent on 127.0.0.1:PORT, which Claude Code and Codex reach over HTTP, in front of one copy of
// each of the agent's connectors.
//
// Each connector runs once here and is offered to pctx through its own unix socket, with all its tools but those that
// need the owner's OK (needsOwner): those are left out and refused, so they stay direct tool calls, asked first. A
// connector is offered once it answered the MCP handshake and its tool list (within PROBE_SECONDS, each in parallel);
// one that didn't is left out, named in the server's instructions, and tried again every RETRY_SECONDS, so it never
// stops the others.
import { mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { errorText } from '@agentlab/core/text-rules';
import { asScalarString as str, isRecord } from '@agentlab/platform/utils/json';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Tool as McpTool } from '@modelcontextprotocol/sdk/types.js';
import { Context, Effect, Exit, Layer, Ref, Scope } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { writeText } from '@/core/files.ts';
import { Runner } from '@/core/runner.ts';
import { ConnectorCallFailed, ConnectorProbeFailed } from './errors.ts';
import {
  needsOwner,
  noAnswer,
  pctxConfig,
  PCTX,
  PORT,
  refused,
  specs,
  TIMES,
  URL,
  type Message,
  type Spec,
} from './utils/codeservice.ts';

// What a connector is at the moment: its tools (all but those that need the owner's OK), why it is left out, when it
// was last tried (epoch ms), its process and whether it answers.
export interface ConnectorState {
  readonly tools: McpTool[];
  readonly error: string;
  readonly tried: number;
  readonly pid: number | undefined;
  readonly up: boolean;
}

// One connector's process, its handshake and tools, and the socket pctx reaches it on.
export interface CodeConnector {
  readonly key: string;
  readonly spec: Spec;
  readonly socket: string;
  readonly state: Effect.Effect<ConnectorState>;
  // starts it and asks its handshake and tool list; false (and `state.error` says why) when it did not answer in time
  readonly start: (probeMs?: number) => Effect.Effect<boolean>;
  readonly stop: Effect.Effect<void>;
  // pctx's request -> our answer (undefined for a notification): the handshake and tool list as cached, a call of a
  // tool it offers passed on, anything else refused
  readonly answer: (msg: Message) => Effect.Effect<Message | undefined>;
  readonly call: (params: Record<string, unknown>) => Effect.Effect<unknown>;
}

// What a started connector holds open until it is stopped: its client (the process), its socket's server, and the scope
// that closes them.
interface Live {
  readonly client: Client;
  readonly scope: Scope.Closeable;
}

interface Held extends ConnectorState {
  readonly alive: boolean;
  readonly serverInfo: Record<string, unknown>;
}

const NOT_STARTED: Held = { tools: [], error: '', tried: 0, pid: undefined, up: false, alive: false, serverInfo: {} };

const stateOf = (held: Held): ConnectorState => ({
  tools: held.tools,
  error: held.error,
  tried: held.tried,
  pid: held.pid,
  up: !held.error && held.alive,
});

export class ConnectorsCodeserviceService extends Context.Service<
  ConnectorsCodeserviceService,
  {
    // a connector in `folder` under `key`; stopped when the scope it is made in ends
    readonly connector: (folder: string, key: string, spec: Spec) => Effect.Effect<CodeConnector, never, Scope.Scope>;
    // keeps the connectors and pctx in line with what is set up: new connectors and sign-ins are tried on the next tick,
    // ones left out every retryMs, a stopped one at once; pctx restarts when what it offers changes
    readonly serve: Effect.Effect<never, never, Scope.Scope>;
  }
>()('agentlab/connectors/ConnectorsCodeserviceService', {
  make: Effect.gen(function* make() {
    const ctx = yield* AgentCtx;
    const run = (yield* Runner).promise;

    const connector = (folder: string, key: string, spec: Spec) =>
      Effect.gen(function* connectorOf() {
        const socket = join(folder, `${key}.sock`);
        const held = yield* Ref.make<Held>(NOT_STARTED);
        const live = yield* Ref.make<Live | undefined>(undefined);

        const call = (params: Record<string, unknown>) =>
          Effect.gen(function* callTool() {
            const name = str(params['name']);
            if (!(yield* Ref.get(held)).tools.some((t) => t.name === name)) {
              return refused(
                `${name} needs your owner's OK: ask your owner first, then call it directly (not from a script).`,
              );
            }
            const open = (yield* Ref.get(live))?.client;
            if (!open) return refused(`${key} did not answer: it is not running`);
            const args = isRecord(params['arguments']) ? params['arguments'] : {};
            return yield* Effect.tryPromise({
              try: () => open.callTool({ name, arguments: args }, undefined, { timeout: TIMES.callMs }),
              catch: (failure) => new ConnectorCallFailed({ message: errorText(failure) }),
            }).pipe(Effect.catch((failure) => Effect.succeed(refused(`${key} did not answer: ${failure.message}`))));
          });

        const answer = (msg: Message) =>
          Effect.gen(function* answerRequest() {
            const id = msg['id'];
            if (id === undefined || id === null) return undefined;
            const method = str(msg['method']);
            const params = isRecord(msg['params']) ? msg['params'] : {};
            const { tools, serverInfo } = yield* Ref.get(held);
            let result: unknown;
            if (method === 'initialize') {
              result = {
                protocolVersion: str(params['protocolVersion']) || '2025-06-18',
                capabilities: { tools: {} },
                // name and version are both required: pctx refuses a handshake without either
                serverInfo: { name: key, version: '1', ...serverInfo },
              };
            } else if (method === 'ping') result = {};
            else if (method === 'tools/list') result = { tools };
            else if (method === 'tools/call') result = yield* call(params);
            else return { jsonrpc: '2.0', id, error: { code: -32601, message: `${method} is not offered` } };
            return { jsonrpc: '2.0', id, result };
          });

        const stop = Effect.gen(function* stopConnector() {
          const open = yield* Ref.getAndSet(live, undefined);
          yield* Ref.update(held, (h) => ({ ...h, alive: false, pid: undefined }));
          if (open) yield* Scope.close(open.scope, Exit.void); // its socket's server closes first, then the process
        });

        // the socket pctx's nc relays to: each request answered, the calls side by side and the rest in order
        const listen = (scope: Scope.Scope) =>
          Effect.gen(function* listening() {
            yield* Effect.sync(() => {
              rmSync(socket, { force: true });
            });
            // pctx's nc closes its side once it sent everything: answers still go back on the open half
            const served = yield* Effect.acquireRelease(
              Effect.sync(() =>
                createServer({ allowHalfOpen: true }, (sock) => {
                  let buffered = '';
                  const calls: Promise<void>[] = [];
                  let order = Promise.resolve();
                  const reply = async (msg: Message) => {
                    const out = await run(answer(msg));
                    if (out !== undefined && sock.writable) sock.write(`${JSON.stringify(out)}\n`);
                  };
                  sock.setEncoding('utf8');
                  sock.on('data', (chunk: string) => {
                    buffered += chunk;
                    let nl;
                    while ((nl = buffered.indexOf('\n')) !== -1) {
                      const line = buffered.slice(0, nl);
                      buffered = buffered.slice(nl + 1);
                      let msg: unknown;
                      try {
                        msg = JSON.parse(line);
                      } catch {
                        continue;
                      }
                      if (!isRecord(msg)) continue;
                      // calls run side by side (a script's Promise.all), the rest in order
                      if (msg['method'] === 'tools/call') calls.push(reply(msg));
                      else order = order.then(() => reply(msg));
                    }
                  });
                  sock.on('end', () => {
                    void Promise.all([order, ...calls]).then(() => sock.end()); // every call answered before it closes
                  });
                  sock.on('error', () => undefined); // pctx may have gone
                }),
              ),
              (closing) =>
                Effect.callback((resume) => {
                  closing.close(() => {
                    resume(Effect.void);
                  });
                }),
            );
            yield* Effect.callback((resume) => {
              served.listen(socket, () => {
                resume(Effect.void);
              });
            });
          }).pipe(Scope.provide(scope));

        // the process, its handshake and its tool list, each within probeMs
        const probe = (made: Client, transport: StdioClientTransport, probeMs: number) =>
          Effect.gen(function* probing() {
            const asked = <A>(what: string, work: () => Promise<A>) =>
              Effect.tryPromise({
                try: work,
                catch: (failure) => new ConnectorProbeFailed({ message: errorText(failure) }),
              }).pipe(
                Effect.timeoutOrElse({
                  duration: probeMs,
                  orElse: () => Effect.fail(new ConnectorProbeFailed({ message: noAnswer(what, probeMs) })),
                }),
              );
            yield* asked('initialize', () => made.connect(transport, { timeout: probeMs }));
            yield* Ref.update(held, (h) => ({ ...h, alive: true, pid: transport.pid ?? undefined }));
            const found: McpTool[] = [];
            let cursor: string | undefined;
            do {
              const next: string | undefined = cursor;
              const page = yield* asked('tools/list', () =>
                made.listTools(next ? { cursor: next } : {}, { timeout: probeMs }),
              );
              found.push(...page.tools);
              cursor = page.nextCursor;
            } while (cursor);
            return found.filter((t) => !needsOwner(t));
          });

        const start = (probeMs: number = TIMES.probeMs) =>
          Effect.gen(function* startConnector() {
            yield* stop;
            yield* Ref.update(held, (h) => ({ ...h, tried: Date.now(), error: '' }));
            const [command = '', ...args] = spec.command;
            const env: Record<string, string> = {};
            for (const [k, v] of Object.entries({ ...process.env, ...spec.env })) if (v !== undefined) env[k] = v;
            const transport = new StdioClientTransport({ command, args, env, stderr: 'inherit' });
            const scope = yield* Scope.make();
            const made = yield* Effect.acquireRelease(
              Effect.sync(() => {
                const client = new Client({ name: 'agentlab-code-mode', version: '1' });
                client.onclose = () => {
                  void run(Ref.update(held, (h) => ({ ...h, alive: false })));
                };
                return client;
              }),
              (client) => Effect.tryPromise(() => client.close()).pipe(Effect.ignore),
            ).pipe(Scope.provide(scope));
            yield* Ref.set(live, { client: made, scope });
            const probed = yield* probe(made, transport, probeMs).pipe(
              Effect.flatMap((tools) =>
                Effect.gen(function* answered() {
                  yield* Ref.update(held, (h) => ({ ...h, tools, serverInfo: { ...made.getServerVersion() } }));
                  yield* listen(scope);
                }),
              ),
              Effect.as(true),
              Effect.catch((failure) =>
                Effect.gen(function* failed() {
                  yield* stop;
                  yield* Ref.update(held, (h) => ({ ...h, error: failure.message }));
                  return false;
                }),
              ),
            );
            return probed;
          });

        yield* Effect.addFinalizer(() => stop);
        return {
          key,
          spec,
          socket,
          state: Effect.map(Ref.get(held), stateOf),
          start,
          stop,
          answer,
          call,
        } satisfies CodeConnector;
      });

    // pctx and the connectors it offers, kept in line with what is set up
    const serve = Effect.gen(function* serving() {
      const scope = yield* Scope.Scope;
      yield* Effect.sync(() => {
        mkdirSync(ctx.paths.codeMode, { recursive: true, mode: 0o700 });
      });
      const running = yield* Ref.make(new Map<string, CodeConnector>());
      const pctx = yield* Ref.make<{ proc: ReturnType<typeof Bun.spawn>; scope: Scope.Closeable } | undefined>(
        undefined,
      );
      const offered = yield* Ref.make('');

      const spawnPctx = (path: string) =>
        Effect.gen(function* spawning() {
          const own = yield* Scope.make();
          // stateful: a chat's session keeps its connections, instead of new ones for every call
          const listenOn = ['--host', '127.0.0.1', '--port', String(PORT), '--no-banner'];
          const proc = yield* Effect.acquireRelease(
            Effect.sync(() =>
              Bun.spawn([PCTX, '--config', path, 'code-mode', 'start', ...listenOn, '--stateful-http'], {
                stdout: 'inherit',
                stderr: 'inherit',
              }),
            ),
            (started) =>
              started.exitCode === null
                ? Effect.promise(async () => {
                    started.kill();
                    await started.exited;
                  })
                : Effect.void,
          ).pipe(Scope.provide(own));
          return { proc, scope: own };
        });

      const tick = Effect.gen(function* ticking() {
        const wanted = specs(ctx);
        const connectors = yield* Ref.get(running);
        for (const [key, c] of connectors) {
          if (!(key in wanted)) {
            yield* c.stop;
            connectors.delete(key);
          }
        }
        const due: CodeConnector[] = [];
        for (const [key, spec] of Object.entries(wanted)) {
          const c = connectors.get(key);
          if (!c || !Bun.deepEquals(c.spec, spec)) {
            if (c) yield* c.stop;
            const made = yield* connector(ctx.paths.codeMode, key, spec).pipe(Scope.provide(scope));
            connectors.set(key, made);
            due.push(made);
          } else {
            const now = yield* c.state;
            if (!now.up && (!now.error || Date.now() - now.tried > TIMES.retryMs)) due.push(c);
          }
        }
        yield* Effect.all(
          due.map((c) => c.start()),
          { concurrency: 'unbounded' },
        );
        for (const c of due) {
          const now = yield* c.state;
          ctx.log.info(now.up ? `${c.key}: offered, ${now.tools.length} tools` : `${c.key}: left out (${now.error})`);
        }
        const states = yield* Effect.forEach([...connectors.values()], (c) =>
          Effect.map(c.state, (now) => ({ c, now })),
        );
        const up = states.filter(({ now }) => now.up).map(({ c }) => c);
        const config = pctxConfig(
          up,
          states.filter(({ now }) => !now.up).map(({ c }) => c.key),
        );
        const text = JSON.stringify(config, null, 1);
        const current = yield* Ref.get(pctx);
        if (text !== (yield* Ref.get(offered)) || (current !== undefined && current.proc.exitCode !== null)) {
          if (current) yield* Scope.close(current.scope, Exit.void); // killed, and waited for
          yield* Ref.set(pctx, undefined);
          yield* Ref.set(offered, text);
          if (up.length) {
            const path = join(ctx.paths.codeMode, 'pctx.json');
            writeText(path, text, 0o600);
            yield* Ref.set(pctx, yield* spawnPctx(path));
            ctx.log.info(`pctx serves ${up.map((c) => c.key).join(', ')} on ${URL}`);
          } else ctx.log.info('no connector answers: pctx waits for one');
        }
      });

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* closing() {
          const current = yield* Ref.get(pctx);
          if (current) yield* Scope.close(current.scope, Exit.void);
        }),
      );
      return yield* Effect.forever(Effect.andThen(tick, Effect.sleep(TIMES.tickMs)));
    });

    return { connector, serve };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
