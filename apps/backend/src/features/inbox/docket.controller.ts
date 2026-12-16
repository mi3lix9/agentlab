// Docket's own API through the hub: /api/docket/* is forwarded as it came, with the edge's identity headers and the
// gate's proof; the service finds the viewer from them itself.
import { UPLOAD_MAX } from '@agentlab/core/docket';
import { headerOf } from '@agentlab/platform/auth';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';
import { Http, type Shell } from '@/core/http.ts';
import { Runner } from '@/core/runner.ts';
import { DisplayViewerService, identityOf } from '@/features/display/index.ts';
import type { DocketListeners } from './docket.client.ts';

export interface DocketForwardOptions {
  published: boolean; // the published listener's requests reach Docket's own published listener
  shell: Shell;
  docket: DocketListeners;
}

export class InboxDocketController extends Context.Service<
  InboxDocketController,
  { readonly mount: (app: FastifyInstance, options: DocketForwardOptions) => void }
>()('agentlab/inbox/InboxDocketController', {
  make: Effect.gen(function* make() {
    const http = yield* Http;
    const run = yield* Runner;
    const viewer = yield* DisplayViewerService;
    return {
      mount: (app, { published, shell, docket }) => {
        const listener = docket.of(published);
        // an upload's body is the file: Docket's own limit, plus room
        app.all('/api/docket/*', { bodyLimit: UPLOAD_MAX + 65536 }, (req, reply) => {
          const who = viewer.identify(req, published);
          if (!who.ok) return http.json(shell, req, reply, { ok: false, error: `not allowed: ${who.why}` }, 403);
          if (req.method !== 'GET' && req.method !== 'HEAD' && !http.sameOrigin(req))
            return http.json(shell, req, reply, { ok: false, error: 'cross-site request refused' }, 403);
          const body = Buffer.isBuffer(req.body) && req.body.length ? new Uint8Array(req.body) : undefined;
          return run.promise(
            Effect.map(
              Effect.promise(() =>
                listener.forward(
                  req.method,
                  req.url,
                  identityOf(req.headers),
                  body,
                  headerOf(req.headers)('if-none-match'),
                  req.headers['content-type'],
                ),
              ),
              (out) => {
                reply.headers(out.headers);
                if (!out.etag)
                  return http.send(shell, req, reply, out.status, out.body, out.type, out.cache || 'no-store');
                // a versioned answer: the browser keeps it and asks again with If-None-Match, a 304 while it is the same
                void reply.header('ETag', out.etag);
                if (out.status === 304)
                  return reply
                    .code(304)
                    .header('Cache-Control', 'private, no-cache')
                    .header('Vary', 'Accept-Encoding')
                    .header('X-Hub-Build', shell.build)
                    .send();
                return http.send(shell, req, reply, out.status, out.body, out.type, 'private, no-cache');
              },
            ),
          );
        });
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(Http.layer));
}
