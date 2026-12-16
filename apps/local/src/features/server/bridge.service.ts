// The MCP server talks over stdio; the agent reaches it over streamable HTTP. Each session the agent opens gets its own
// server process, and every request is checked against the token before anything else reads it. Every answer is plain
// JSON (a quick tunnel can't carry an event stream), so there is no GET stream: it is refused.
import { errorText } from '@agentlab/platform/utils/text';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { isInitializeRequest, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { Context, Effect, Layer, Option, type Scope } from 'effect';
import { randomUUID } from 'node:crypto';
import { ServerFailed } from './errors.ts';
import { listenFailure, refuse } from './utils/refuse.ts';
import { tokenMatches } from './utils/token.ts';
import type { Bridge, BridgeOptions } from './utils/types.ts';

interface Session {
  http: WebStandardStreamableHTTPServerTransport;
  stdio: StdioClientTransport;
  seen: number;
}

const PATH = '/mcp';

export class ServerBridgeService extends Context.Service<
  ServerBridgeService,
  {
    // listens until the scope closes; then its sessions end, each with its server
    readonly start: (o: BridgeOptions) => Effect.Effect<Bridge, ServerFailed, Scope.Scope>;
  }
>()('agentlab/server/ServerBridgeService', {
  make: Effect.sync(() => ({
    start: (o) =>
      Effect.gen(function* starting() {
        const said = o.said ?? (() => undefined);
        const maxSessions = o.maxSessions ?? 16;
        const idleMs = o.idleMs ?? 60 * 60_000;
        const sessions = new Map<string, Session>();

        const closeBoth = (s: Session) => Effect.promise(() => Promise.allSettled([s.http.close(), s.stdio.close()]));

        const close = (id: string, why: string): Effect.Effect<void> =>
          Effect.gen(function* closing() {
            const s = sessions.get(id);
            if (!s) return;
            sessions.delete(id);
            said(`session closed (${why}), ${sessions.size} open`);
            yield* closeBoth(s);
          });

        const open: Effect.Effect<Session> = Effect.gen(function* opening() {
          if (sessions.size >= maxSessions) {
            const oldest = [...sessions.entries()].toSorted((a, b) => a[1].seen - b[1].seen)[0];
            if (oldest) yield* close(oldest[0], 'too many sessions');
          }
          const stdio = new StdioClientTransport({ ...o.server, stderr: 'pipe' });
          const session: Session = {
            stdio,
            seen: Date.now(),
            http: new WebStandardStreamableHTTPServerTransport({
              sessionIdGenerator: () => randomUUID(),
              enableJsonResponse: true,
              onsessioninitialized: (id) => {
                sessions.set(id, session);
                said(`session opened, ${sessions.size} open`);
              },
              onsessionclosed: (id) => {
                Effect.runFork(close(id, 'the agent ended it'));
              },
            }),
          };
          // a response goes back as the JSON answer of its own request (the transport routes it by id)
          session.http.onmessage = (message: JSONRPCMessage) => void stdio.send(message).catch(() => undefined);
          stdio.onmessage = (message: JSONRPCMessage) => void session.http.send(message).catch(() => undefined);
          stdio.onclose = () => {
            if (session.http.sessionId) Effect.runFork(close(session.http.sessionId, 'its server exited'));
            else void session.http.close();
          };
          stdio.stderr?.on('data', (chunk: Buffer) => {
            for (const line of chunk.toString().split('\n').filter(Boolean)) said(`server: ${line.slice(0, 300)}`);
          });
          yield* Effect.promise(() => stdio.start());
          yield* Effect.promise(() => session.http.start());
          return session;
        });

        const handle = (req: Request): Effect.Effect<Response> =>
          Effect.gen(function* handling() {
            if (new URL(req.url).pathname !== PATH) return refuse(404, 'Not found: the address ends in /mcp');
            if (!tokenMatches(req.headers.get('authorization'), o.token)) return refuse(401, 'Unauthorized');
            if (req.method === 'GET')
              return refuse(405, 'No event stream here: POST instead', { allow: 'POST, DELETE' });
            const id = req.headers.get('mcp-session-id');
            if (id) {
              const s = sessions.get(id);
              if (!s) return refuse(404, 'Session not found');
              s.seen = Date.now();
              return yield* Effect.promise(() => s.http.handleRequest(req));
            }
            if (req.method !== 'POST') return refuse(400, 'No session: start with initialize');
            const read = yield* Effect.option(Effect.tryPromise(() => req.json()));
            if (Option.isNone(read)) return refuse(400, 'The body is not JSON');
            const body = read.value;
            const first: unknown = Array.isArray(body) ? (body as unknown[])[0] : body;
            if (!isInitializeRequest(first)) return refuse(400, 'No session: start with initialize');
            const s = yield* open;
            const answer = yield* Effect.promise(() => s.http.handleRequest(req, { parsedBody: body }));
            // an initialize that did not open a session leaves nothing running
            if (!s.http.sessionId) yield* closeBoth(s);
            return answer;
          });

        const server = yield* Effect.acquireRelease(
          Effect.try({
            // idleTimeout 0: a tool call can take as long as it takes
            try: () =>
              Bun.serve({
                hostname: o.host,
                port: o.port,
                idleTimeout: 0,
                fetch: (req) => Effect.runPromise(handle(req)),
              }),
            catch: (error) => new ServerFailed({ message: listenFailure(o.port, errorText(error)) }),
          }),
          (listening) =>
            Effect.gen(function* stopping() {
              yield* Effect.forEach([...sessions.keys()], (id) => close(id, 'stopping'), {
                concurrency: 'unbounded',
                discard: true,
              });
              yield* Effect.promise(() => listening.stop(true));
            }),
        );

        const sweep = Effect.sync(() => {
          const now = Date.now();
          for (const [id, s] of sessions) if (now - s.seen > idleMs) Effect.runFork(close(id, 'idle'));
        });
        yield* Effect.forkScoped(Effect.sleep(Math.min(idleMs, 60_000)).pipe(Effect.andThen(sweep), Effect.forever));
        return { port: server.port ?? o.port, sessions: () => sessions.size };
      }),
  })),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
