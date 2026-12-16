// People's own routes (contracts' `docket`): their handle and name.
import { docket } from '@agentlab/core/docket';
import { serve } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Layer } from 'effect';
import { useLogger } from 'evlog/effect';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Answer } from '@/core/answer.ts';
import { Runner } from '@/core/runner.ts';
import { PeopleService } from './service.ts';

const REFUSED = { NotInCluster: 403, BadHandle: 400, HandleTaken: 400 } as const;

export class PeopleController extends Context.Service<
  PeopleController,
  {
    readonly routes: (app: FastifyInstance, viewer: (req: FastifyRequest) => { email: string }) => void;
  }
>()('agentlab/people/PeopleController', {
  make: Effect.gen(function* make() {
    const people = yield* PeopleService;
    const answer = yield* Answer;
    const run = (yield* Runner).promise;
    return {
      routes: (app, viewer) => {
        serve(app, docket.setHandle, (i, req) => {
          const who = viewer(req);
          const work = Effect.gen(function* setHandle() {
            const log = yield* useLogger();
            log.set({ person: { handle: i.handle } });
            const me = yield* people.setHandle(who.email, i.handle, i.name);
            return { message: `You are @${me.handle}.`, issue: null };
          });
          return run(answer.answeredWith('docket.people.set-handle', work, REFUSED));
        });
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(PeopleService.layer),
    Layer.provide(Answer.layer),
  );
}
