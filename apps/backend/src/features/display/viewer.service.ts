// Who is asking, and the view their request reads: the edge's X-Agentlab-User, trusted only with the gate's proof; on the
// published listener, the published port's one person when it has none.
import { headerOf, identify, keyBytes, type Viewer } from '@agentlab/platform/auth';
import { hostOfHeader } from '@agentlab/core/names';
import { Context, Effect, Layer } from 'effect';
import type { FastifyRequest } from 'fastify';
import { readFileSync } from 'node:fs';
import { HubBase } from '@/core/base.ts';
import type { DocketListeners } from '@/features/inbox/index.ts';
import { DisplayService } from './service.ts';
import { identityOf } from './utils/identity.ts';
import type { View, ViewServices } from './utils/view.ts';

export type Identified = { ok: true; viewer: Viewer } | { ok: false; why: string };

export interface ViewerOptions {
  gateKey: string; // the gate's session.key, which signs X-Agentlab-Proof
  publishedOwner: string; // one-person clusters on a host port: there is no edge, so no identity headers
  allowNone: boolean; // auth.mode "none" answers only with this set (local testing)
  services: ViewServices;
  docket: DocketListeners;
}

export class DisplayViewerService extends Context.Service<
  DisplayViewerService,
  {
    readonly identify: (req: FastifyRequest, published: boolean) => Identified;
    // the request's view as this viewer, with the display settings as they are now
    readonly view: (req: FastifyRequest, viewer: Viewer, published: boolean) => Effect.Effect<View>;
  }
>()('agentlab/display/DisplayViewerService', {
  make: (options: ViewerOptions) =>
    Effect.gen(function* make() {
      const { cluster } = yield* HubBase;
      const display = yield* DisplayService;
      return {
        identify: (req, published) => {
          let key: Uint8Array | undefined;
          try {
            key = keyBytes(readFileSync(options.gateKey, 'utf8'));
          } catch {
            key = undefined; // no session key proves nothing: nobody gets in
          }
          const trust = {
            key,
            publishedOwner: published ? options.publishedOwner : '',
            allowNone: options.allowNone,
          };
          return identify(cluster(), headerOf(req.headers), trust);
        },
        view: (req, viewer, published) =>
          Effect.map(display.load, (shown) => ({
            services: options.services,
            ctx: {
              cluster: cluster(),
              viewer,
              host: hostOfHeader(headerOf(req.headers)('host')),
              display: shown,
            },
            identity: identityOf(req.headers),
            from: headerOf(req.headers)('x-forwarded-for') ?? '',
            // the published listener's requests reach Docket's own published listener: no other one takes them as its person
            docket: options.docket.of(published),
          })),
      };
    }),
}) {
  static layer(options: ViewerOptions): Layer.Layer<DisplayViewerService, never, HubBase | DisplayService> {
    return Layer.effect(this, this.make(options));
  }
}
