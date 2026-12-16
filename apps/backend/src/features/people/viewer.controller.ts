// A request's viewer, from the gate's proof (checked here, never taken from a parameter): one of the cluster's people.
import { headerOf, identify, type Trust } from '@agentlab/platform/auth';
import { refuse } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Layer } from 'effect';
import type { FastifyRequest } from 'fastify';
import { DocketBase } from '@/core/docket-base.ts';
import type { PersonWho } from '@/features/boards/index.ts';

export class PeopleViewerController extends Context.Service<
  PeopleViewerController,
  {
    // `trust`: what the listener the request came in on takes as proof
    readonly viewerOf: (trust: () => Trust, req: FastifyRequest) => PersonWho;
  }
>()('agentlab/people/PeopleViewerController', {
  make: Effect.gen(function* make() {
    const { cluster } = yield* DocketBase;
    return {
      viewerOf: (trust, req) => {
        const found = identify(cluster(), headerOf(req.headers), trust());
        if (!found.ok) throw refuse(401, found.why);
        if (!found.viewer.email || found.viewer.email === 'local') {
          throw refuse(403, 'Docket is for the cluster’s people.');
        }
        return { kind: 'person', email: found.viewer.email, admin: found.viewer.admin };
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
