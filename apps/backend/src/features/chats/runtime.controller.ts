// The routes into the agent's T3: contracts' `runtime` behind the owner's key (the hub, the gate, the host, agentctl,
// the updater), and the reads of contracts' `bridge` behind a companion's key. The scope they are served in checks
// the key; each route decodes, asks the runtime service and maps a T3 failure to its status.
import { bridge } from '@agentlab/core/bridge';
import { runtime } from '@agentlab/core/runtime';
import { serve } from '@agentlab/platform/rpc/fastify';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';
import { Runner } from '@/core/runner.ts';
import { ChatsRuntimeService } from './runtime.service.ts';
import { answerOf } from './utils/answer.ts';

export class ChatsRuntimeController extends Context.Service<
  ChatsRuntimeController,
  {
    // contracts' `runtime`: `app` is a scope that admits the owner's key alone
    readonly owner: (app: FastifyInstance) => void;
    // contracts' `bridge` reads: `app` is a scope that admits a companion's key alone
    readonly companion: (app: FastifyInstance) => void;
  }
>()('agentlab/chats/ChatsRuntimeController', {
  make: Effect.gen(function* chatsRuntimeController() {
    const r = yield* ChatsRuntimeService;
    const run = (yield* Runner).promise;
    const mapped = <A, E extends Parameters<typeof answerOf>[0]>(work: Effect.Effect<A, E>) =>
      run(Effect.mapError(work, answerOf));
    return {
      owner: (app) => {
        serve(app, runtime.activity, () => mapped(r.activity));
        serve(app, runtime.watch, (input) => mapped(r.watch(input)));
        serve(app, runtime.thread, (input) => run(Effect.map(r.issue(input.thread), (issue) => ({ issue }))));
        serve(app, runtime.review, (input) => mapped(Effect.map(r.review(input.thread), (review) => ({ review }))));
        serve(app, runtime.refused, (input) =>
          run(Effect.as(r.refused(input.thread, input.why), { ok: true as const })),
        );
        serve(app, runtime.busy, () => mapped(Effect.map(r.busy, (busy) => ({ busy }))));
        serve(app, runtime.inflight, () => mapped(Effect.map(r.inflight, (runs) => ({ runs }))));
        serve(app, runtime.worktrees, () => mapped(r.worktrees));
        serve(app, runtime.notice, (input) => mapped(r.notice(input)));
        serve(app, runtime.projects, () => mapped(Effect.map(r.projects, (projects) => ({ projects }))));
        serve(app, runtime.addProject, (input) =>
          mapped(Effect.as(r.addProject(input.title, input.path), { ok: true as const })),
        );
        serve(app, runtime.startChat, (input) => mapped(Effect.map(r.startChat(input), (thread) => ({ thread }))));
        serve(app, runtime.restart, () => mapped(Effect.as(r.restart, { ok: true as const })));
        serve(app, runtime.health, () => run(Effect.map(r.health, (up) => ({ up }))));
      },
      companion: (app) => {
        serve(app, bridge.read, (input) => mapped(r.chats(input.chats)));
        serve(app, bridge.wait, (input) =>
          mapped(Effect.map(r.changed(input.chats, input.waitS * SECOND_MS), (changed) => ({ changed }))),
        );
        serve(app, bridge.record, (input) => mapped(r.record(input.thread)));
        serve(app, bridge.states, (input) => mapped(Effect.map(r.states(input.threads), (states) => ({ states }))));
        serve(app, bridge.settled, (input) =>
          run(Effect.map(r.settled(input.thread, input.waitS * SECOND_MS), (settled) => ({ settled }))),
        );
        serve(app, bridge.routing, () => mapped(r.routing));
        serve(app, bridge.model, () => run(Effect.map(r.model, (model) => ({ model }))));
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(ChatsRuntimeService.layer));
}
