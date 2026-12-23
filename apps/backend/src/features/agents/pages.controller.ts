// What the Accounts app answers without a key: health and the two redirects (/ to the hub's Accounts page, /browser to
// the agent's screen), which the edge sends behind the gate. Every response of the app says not to cache it.
import { health } from '@agentlab/core/bridge';
import { serve } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { Browser } from '@/core/browser.ts';
import { forwardedScheme } from '@/core/utils/forwarded.ts';
import { Runner } from '@/core/runner.ts';
import { publicUrl } from '@/features/agent-settings/index.ts';

const NO_BROWSER =
  '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<meta http-equiv="refresh" content="5"><title>No browser open</title>' +
  '<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;' +
  'background:#f5f5f7;color:#1d1d1f}@media(prefers-color-scheme:dark){body{background:#000;color:#f5f5f7}}' +
  'main{max-width:28rem;padding:1.5rem}p{color:#86868b}</style>' +
  "<main><h1>No browser open right now</h1><p>The agent's screen appears here while it uses Chrome (for example" +
  ' when it tests a page). This page checks again every few seconds.</p></main>';

export class AgentsPagesController extends Context.Service<
  AgentsPagesController,
  { readonly routes: (app: FastifyInstance) => void }
>()('agentlab/agents/AgentsPagesController', {
  make: Effect.gen(function* make() {
    const ctx = yield* AgentCtx;
    const run = (yield* Runner).promise;
    const browser = yield* Browser;
    return {
      routes: (app) => {
        app.addHook('onRequest', (_req, reply, done) => {
          reply.header('cache-control', 'no-store');
          done();
        });
        serve(app, health, () => Promise.resolve({ ok: true }));
        app.get('/', (req, reply) =>
          run(
            Effect.sync(() => {
              const host = req.headers['x-forwarded-host'] ?? req.headers.host ?? '';
              const proto = forwardedScheme(req.headers['x-forwarded-proto']) || 'https';
              const hub = publicUrl(ctx.env, 'hub', String(host), proto);
              if (!hub) return reply.code(404).type('text/plain').send('open this page from the hub');
              return reply.redirect(`${hub}/agents/${ctx.env.agentId}/accounts`, 302);
            }),
          ),
        );
        app.get('/browser', (req, reply) =>
          run(
            Effect.gen(function* browserPage() {
              const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '');
              const proto = forwardedScheme(req.headers['x-forwarded-proto']) || 'https';
              const view = (yield* browser.up()) ? publicUrl(ctx.env, 'browser', host, proto) : '';
              if (!view) return reply.code(503).type('text/html; charset=utf-8').send(NO_BROWSER);
              const ws = `${new URL(view).pathname.replace(/^\/+|\/+$/g, '')}/websockify`.replace(/^\/+/, ''); // under the edge's prefix
              return reply.redirect(`${view}/vnc.html?autoconnect=1&resize=scale&path=${ws}`, 302);
            }),
          ),
        );
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(Browser.layer));
}
