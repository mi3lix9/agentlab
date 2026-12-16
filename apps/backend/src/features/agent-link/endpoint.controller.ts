// The agent end's door: the WebSocket the Docket service dials, let in by the link key alone.
import websocket from '@fastify/websocket';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';
import { KEY_HEADER, LINK_PATH, REFUSED } from '@agentlab/core/docket-link';
import type { Channel } from '@agentlab/platform/rpc/link';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { keyMatches } from '@/core/key.ts';
import type { DocketLink } from './agent.client.ts';

export class AgentLinkEndpointController extends Context.Service<
  AgentLinkEndpointController,
  { readonly routes: (app: FastifyInstance, link: DocketLink) => Effect.Effect<void> }
>()('agentlab/agent-link/AgentLinkEndpointController', {
  make: Effect.gen(function* make() {
    const ctx = yield* AgentCtx;
    return {
      routes: (app, link) =>
        Effect.gen(function* routes() {
          yield* Effect.promise(() => Promise.resolve(app.register(websocket)));
          app.get(LINK_PATH, { websocket: true }, (socket, req) => {
            const given = req.headers[KEY_HEADER];
            if (!keyMatches(ctx.paths.docketLinkKey, typeof given === 'string' ? given : '')) {
              socket.close(REFUSED, 'not this agent');
              return;
            }
            const channel: Channel = {
              send: (text) => {
                socket.send(text);
              },
              onMessage: (fn) => {
                socket.on('message', (data: Buffer) => {
                  fn(data.toString('utf8'));
                });
              },
              onClose: (fn) => {
                socket.on('close', fn);
              },
            };
            link.attach(channel, () => {
              socket.close(1000, 'replaced');
            });
            ctx.log.info('docket link: Docket connected');
          });
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
