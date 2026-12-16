// The hub's internal API (port 8081; the edge never routes to it): the Docket service's notices for people, each one
// push to their devices and a row on Home until they read it. The hub also sits on every agent network, so with
// `docketHost` only requests from that host's addresses are heard: an agent can't push to anyone's phone.
import { notify as docketNotify } from '@agentlab/core/docket-notify';
import { fromHost } from '@agentlab/platform/auth';
import { serve, useContracts } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';
import { Runner } from '@/core/runner.ts';
import type { ViewServices } from '@/features/display/index.ts';
import { notifyDocket } from './utils/docket.ts';

export class InboxInternalController extends Context.Service<
  InboxInternalController,
  { readonly mount: (app: FastifyInstance, services: ViewServices, docketHost?: string) => void }
>()('agentlab/inbox/InboxInternalController', {
  make: Effect.gen(function* make() {
    const run = yield* Runner;
    return {
      mount: (app, services, docketHost) => {
        useContracts(app);
        app.get('/health', () => 'ok');
        if (docketHost) {
          app.addHook('onRequest', (req, reply) =>
            req.url === '/health'
              ? Promise.resolve()
              : run.promise(
                  Effect.map(
                    Effect.promise(() => fromHost(req.socket.remoteAddress, docketHost)),
                    (heard) =>
                      heard
                        ? undefined
                        : reply.code(403).send({ ok: false, error: 'only the Docket service sends notices' }),
                  ),
                ),
          );
        }
        serve(app, docketNotify, (input) =>
          run.promise(
            Effect.as(
              Effect.promise(() => notifyDocket(services, input)),
              { ok: true as const },
            ),
          ),
        );
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
