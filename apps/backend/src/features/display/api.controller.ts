// The hub's HTTP shell on Fastify: the web app's files, /health, and the JSON API's one dispatch over the route table
// every feature adds to, scoped to the signed-in person (hidden or out-of-scope things are never answered).
import { errorText } from '@agentlab/platform/utils/text';
import type { Logger } from '@agentlab/platform/log';
import { Cause, Context, Effect, Exit, Layer } from 'effect';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Refusal } from '@/core/answer.ts';
import { Http, type Shell } from '@/core/http.ts';
import { Runner } from '@/core/runner.ts';
import { HubForbidden, HubNotFound } from './errors.ts';
import { firstReads } from './utils/first-reads.ts';
import { resolveRoute } from './utils/resolve.ts';
import type { Json, Method, Route } from './utils/routes.ts';
import type { View } from './utils/view.ts';
import { DisplayViewerService } from './viewer.service.ts';
import { createHash } from 'node:crypto';

export interface ApiOptions {
  routes: readonly Route[]; // every feature's, in the order they are matched
  published: boolean; // the listener behind a one-person cluster's published port
  shell: Shell;
  log: Logger;
}

const NOT_JSON = 'a JSON object, please';
const FIRST_WAIT_MS = 300; // a page never waits longer than this for the answers sent inside it

export class DisplayApiController extends Context.Service<
  DisplayApiController,
  { readonly mount: (app: FastifyInstance, options: ApiOptions) => void }
>()('agentlab/display/DisplayApiController', {
  make: Effect.gen(function* make() {
    const http = yield* Http;
    const run = yield* Runner;
    const viewer = yield* DisplayViewerService;
    return {
      mount: (app, { routes, published, shell, log }) => {
        const gets = routes.filter((r) => r.method === 'GET');
        const posts = routes.filter((r) => r.method === 'POST');
        const denied = (req: FastifyRequest, reply: FastifyReply, error: string, code = 403): FastifyReply =>
          http.json(shell, req, reply, { ok: false, error }, code);

        const answered = (v: View, method: Method, path: string, input: Json): Effect.Effect<unknown, unknown> =>
          Effect.suspend(() => {
            const [handler, groups] = resolveRoute(method === 'GET' ? gets : posts, v.ctx, method, path);
            const out: unknown = handler(v, groups, input);
            return Effect.isEffect(out)
              ? (out as Effect.Effect<unknown, unknown>)
              : Effect.promise(() => Promise.resolve(out));
          });

        // Docket's own answer to this viewer, which it finds from the same proof as a page's own ask.
        const docketAnswer = (v: View, path: string): Effect.Effect<unknown, unknown> =>
          Effect.flatMap(
            Effect.promise(() => v.docket.forward('GET', path, v.identity)),
            (out): Effect.Effect<unknown, unknown> =>
              out.status === 200
                ? Effect.try(() => JSON.parse(new TextDecoder().decode(out.body)) as unknown)
                : Effect.fail(new HubNotFound({ message: path })),
          );

        // The answers a page opens with, by path: only those this viewer may read, and those ready in time.
        const first = (v: View, path: string): Effect.Effect<Record<string, unknown>> => {
          const ready: Record<string, unknown> = {};
          const read = (of: string) =>
            (of.startsWith('/api/docket/') ? docketAnswer(v, of) : answered(v, 'GET', of, {})).pipe(
              Effect.tap((value) => Effect.sync(() => (ready[of] = value))),
              Effect.exit,
            );
          return Effect.forEach(firstReads(path), read, { concurrency: 'unbounded', discard: true }).pipe(
            Effect.raceFirst(Effect.sleep(FIRST_WAIT_MS)),
            Effect.map(() => ({ ...ready })),
          );
        };

        app.get('/health', (req, reply) => http.send(shell, req, reply, 200, 'ok', 'text/plain'));

        const api = (req: FastifyRequest, reply: FastifyReply): FastifyReply | Promise<FastifyReply> => {
          const method = req.method === 'POST' ? 'POST' : 'GET';
          if (method === 'POST' && !http.sameOrigin(req)) return denied(req, reply, 'cross-site request refused');
          const who = viewer.identify(req, published);
          if (!who.ok) return denied(req, reply, `not allowed: ${who.why}`);
          const url = new URL(req.url, 'http://hub');
          const path = url.pathname.replace(/\/+$/, '');
          let input: Json;
          if (method === 'GET') input = Object.fromEntries(url.searchParams);
          else {
            try {
              const raw =
                Buffer.isBuffer(req.body) && req.body.length ? (JSON.parse(req.body.toString('utf8')) as unknown) : {};
              if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(NOT_JSON);
              input = raw as Json;
            } catch (error) {
              return denied(req, reply, errorText(error), 400);
            }
          }
          const answer = Effect.flatMap(viewer.view(req, who.viewer, published), (v) =>
            answered(v, method, path, input),
          );
          return run.promise(
            Effect.map(Effect.exit(answer), (exit): FastifyReply => {
              if (Exit.isSuccess(exit))
                return http.json(shell, req, reply, method === 'GET' ? exit.value : { ok: true, message: exit.value });
              const error = Cause.squash(exit.cause);
              const fail = (code: number, why: string): FastifyReply =>
                http.json(shell, req, reply, method === 'GET' ? { error: why } : { ok: false, error: why }, code);
              if (error instanceof HubForbidden) return fail(403, 'not yours');
              if (error instanceof HubNotFound) return fail(404, 'not found');
              if (error instanceof Refusal || http.isRefused(error)) return fail(400, errorText(error));
              log.error(`${method} ${path} failed:`, error);
              return fail(500, 'Something went wrong on the hub.');
            }),
          );
        };
        app.options('/api/*', (req, reply) => http.preflight(shell, req, reply));
        app.get('/api/*', api);
        app.post('/api/*', api);

        app.get('/*', (req, reply) => {
          const who = viewer.identify(req, published);
          if (!who.ok)
            return http.send(shell, req, reply, 403, `Not allowed (${who.why}).`, 'text/plain; charset=utf-8');
          const path = new URL(req.url, 'http://hub').pathname;
          if (!http.isPage(shell, path)) return http.staticFile(shell, req, reply, path);
          const answers = Effect.flatMap(viewer.view(req, who.viewer, published), (v) => first(v, path));
          const whose = createHash('sha256')
            .update(JSON.stringify({ ...who.viewer, agents: [...who.viewer.agents].toSorted() }))
            .digest('hex')
            .slice(0, 16);
          return http.page(shell, req, reply, whose, run.promise(answers));
        });
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
