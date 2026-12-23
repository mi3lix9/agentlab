// The frontend server: the T3 desktop's custom frontend, served from the build `current` points at, signed with the one key
// the desktop pinned (utils/protocol.ts says how). Builds are the host's work (build.service.ts); this only serves.
import { ListenError } from '@agentlab/platform/io/errors';
import { Context, Effect, Layer, type Scope } from 'effect';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { KeyUnreadable } from './errors.ts';
import { fileIn } from './utils/assets.ts';
import { encodingsOf, SUFFIX, type Encoding, type Served } from './utils/files.ts';
import { readHub, type HubRead } from './utils/hub-read.ts';
import { HEARTBEAT_MS, identityOf, newKeyPem, sha256Hex, watchHeaders, type Identity } from './utils/protocol.ts';
import {
  challengeOf,
  configReply,
  fileReply,
  reply,
  textReply,
  wantOf,
  type Reply,
  type Signing,
} from './utils/reply.ts';

export interface FrontendOptions {
  readonly root: string; // <root>/current is the build served
  readonly keyFile: string; // the private key (PEM), made on first start
  readonly hub: () => string; // the hub's origin as the owner reaches it
  readonly version: () => string; // the agentlab release serving this build
  readonly hubRead?: HubRead | undefined; // how the overlay's reads of the hub are answered from here (none: they are 404)
  readonly heartbeatMs?: number;
  readonly idleTimeoutS?: number; // seconds a plain request may take to move bytes; the watch is exempt
}

// the part of Bun's server the idle timer is set through
export interface IdleTimers {
  readonly timeout: (request: Request, seconds: number) => void;
}

export interface Frontend {
  readonly identity: Identity;
  // one request's answer; a watch stays open until the desktop goes
  readonly respond: (request: Request) => Response | Promise<Response>;
  // what the listener runs: respond, and the watch taken off the idle timer
  readonly handle: (request: Request, server: IdleTimers) => Response | Promise<Response>;
  // listens until the scope closes; the port it listens on (the one asked for, or the one the system gave for 0)
  readonly serve: (port: number, host?: string) => Effect.Effect<number, ListenError, Scope.Scope>;
}

const TEXT = 'text/plain; charset=utf-8';
const TEXTUAL = new TextEncoder();
const NOT_BUILT = 'The T3 frontend is not built yet.';
const HEALTH_PATH = '/health';
const IDLE_TIMEOUT_S = 30; // for a plain request (Bun's default is 10)

export class T3FrontendService extends Context.Service<T3FrontendService, Frontend>()(
  'agentlab/t3-frontend/T3FrontendService',
) {
  static make(options: FrontendOptions): Effect.Effect<Frontend, KeyUnreadable> {
    return Effect.gen(function* making() {
      const identity = yield* Effect.try({
        try: () => {
          if (!existsSync(options.keyFile)) {
            mkdirSync(dirname(options.keyFile), { recursive: true, mode: 0o700 });
            try {
              writeFileSync(options.keyFile, newKeyPem(), { flag: 'wx', mode: 0o600 });
            } catch {
              // another start made it first; if it is still not there, reading it says so
            }
          }
          return identityOf(readFileSync(options.keyFile, 'utf8'));
        },
        catch: (error) => new KeyUnreadable({ path: options.keyFile, why: String(error) }),
      });
      const instance = crypto.randomUUID();

      // the folder `current` names, looked at once per request so a switch never mixes two builds in one answer
      const build = (): string | undefined => {
        try {
          return realpathSync(join(options.root, 'current'));
        } catch {
          return undefined;
        }
      };
      // The build's files as they were sent: the desktop reads every one at each of its starts, with no cache of its own.
      let kept = { folder: '', sent: new Map<string, Served>() };
      const read = (folder: string, path: string, takes: readonly Encoding[]): Served | undefined => {
        if (kept.folder !== folder) kept = { folder, sent: new Map() };
        const { sent } = kept;
        const encoding = takes.find((e) => sent.has(path + SUFFIX[e]) || existsSync(path + SUFFIX[e])) ?? '';
        const found = sent.get(path + SUFFIX[encoding]);
        if (found) return found;
        if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return undefined;
        const body = readFileSync(path + SUFFIX[encoding]);
        const served = { body, digest: sha256Hex(encoding ? readFileSync(path) : body), encoding };
        sent.set(path + SUFFIX[encoding], served);
        return served;
      };

      const watch = (challenge: string): Response => {
        let timer: ReturnType<typeof setInterval> | undefined;
        const text = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(text.encode(': connected\n\n'));
            timer = setInterval(() => {
              controller.enqueue(text.encode(': ping\n\n'));
            }, options.heartbeatMs ?? HEARTBEAT_MS);
          },
          cancel() {
            clearInterval(timer);
          },
        });
        return new Response(stream, { status: 200, headers: watchHeaders(identity, instance, challenge) });
      };

      const answer = (answered: Reply): Response =>
        new Response(answered.body, { status: answered.status, headers: answered.headers });

      // the hub's answer to a read, signed as any file; what the hub could not give is a signed 502 or 504
      const hubReply = async (signing: Signing, target: string | null, from: Headers): Promise<Response> => {
        const read = options.hubRead;
        const asked = read && target !== null ? await readHub(read, target, from) : null;
        if (asked === null) return answer(reply(signing, 404, TEXT, TEXTUAL.encode('not found'), 'no-store'));
        return answer(
          asked.ok
            ? reply(signing, asked.status, asked.type, asked.body, 'no-store')
            : reply(signing, asked.status, TEXT, TEXTUAL.encode(asked.why), 'no-store'),
        );
      };

      const respond = (request: Request): Response | Promise<Response> => {
        const url = new URL(request.url);
        if (url.pathname === HEALTH_PATH) return new Response('ok'); // the container's health check
        const challenge = challengeOf(request.headers);
        const want = wantOf(request.method, url, challenge);
        if (want.kind === 'none') return new Response(null, { status: 404 });
        if (want.kind === 'watch') return watch(want.challenge);
        const signing: Signing = { identity, instance, challenge, url };
        if (want.kind === 'config') {
          return answer(configReply(signing, { hub: options.hub(), version: options.version() }));
        }
        if (want.kind === 'hub') return hubReply(signing, want.target, request.headers);
        const folder = build();
        if (!folder) return answer(textReply(signing, 503, NOT_BUILT));
        const takes = encodingsOf(request.headers.get('accept-encoding'));
        const file = fileIn(folder, want.pathname);
        const page = read(folder, join(folder, 'index.html'), takes);
        const found = file ? read(folder, file, takes) : undefined;
        return answer(fileReply(signing, want.pathname, found, page));
      };

      const isWatch = (request: Request): boolean =>
        wantOf(request.method, new URL(request.url), challengeOf(request.headers)).kind === 'watch';

      const handle = (request: Request, server: IdleTimers): Response | Promise<Response> => {
        if (isWatch(request)) server.timeout(request, 0); // it is silent between heartbeats: never idle-closed
        return respond(request);
      };

      return {
        identity,
        respond,
        handle,
        serve: (port, host = '0.0.0.0') =>
          Effect.acquireRelease(
            Effect.try({
              try: () =>
                Bun.serve({
                  port,
                  hostname: host,
                  idleTimeout: options.idleTimeoutS ?? IDLE_TIMEOUT_S,
                  fetch: handle,
                }),
              catch: (cause) => new ListenError({ port, cause }),
            }),
            (server) => Effect.promise(() => server.stop(true)),
          ).pipe(Effect.map((server) => server.port ?? port)),
      } satisfies Frontend;
    });
  }

  static layer(options: FrontendOptions): Layer.Layer<T3FrontendService, KeyUnreadable> {
    return Layer.effect(this, this.make(options));
  }
}
