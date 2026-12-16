// What the hub (for the agent's owner) asks of this agent's companion records: the list, a companion saved or deleted, and
// the tools each may use (the owner's routes: the app checks who calls before these). Each change tells Docket again.
import { accounts } from '@agentlab/core/accounts';
import { refuse, serve } from '@agentlab/platform/rpc/fastify';
import { Cause, Context, Effect, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { Runner } from '@/core/runner.ts';
import { CompanionInvalid, records as companions } from '@/features/companions/index.ts';
import { ConnectorsService } from '@/features/connectors/index.ts';
import { AgentLinkAgentClient } from './agent.client.ts';
import { AgentLinkHandlersService } from './handlers.service.ts';

export class AgentLinkCompanionsController extends Context.Service<
  AgentLinkCompanionsController,
  { readonly routes: (app: FastifyInstance) => void }
>()('agentlab/agent-link/AgentLinkCompanionsController', {
  make: Effect.gen(function* make() {
    const ctx = yield* AgentCtx;
    const run = (yield* Runner).promise;
    const connectors = yield* ConnectorsService;
    const { link } = yield* AgentLinkAgentClient;
    const handlers = yield* AgentLinkHandlersService;
    const invalid = (error: unknown) => (error instanceof CompanionInvalid ? refuse(400, error.message) : error);
    // the service is told again what its companions are, without the route waiting for it
    const told = Effect.suspend(() => {
      const client = link.client;
      if (!client) return Effect.void;
      return Effect.promise(() => handlers.tell(client)).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            ctx.log.warn('telling Docket our companions failed:', Cause.squash(cause));
          }),
        ),
      );
    });
    const changed = Effect.sync(() => {
      void run(told);
    });
    const ok = { ok: true as const };
    return {
      routes: (app) => {
        serve(app, accounts.companions, () =>
          run(
            Effect.gen(function* list() {
              return {
                companions: companions.list(ctx),
                connectors: yield* connectors.added,
                own: companions.ownTools(ctx),
              };
            }),
          ),
        );
        serve(app, accounts.saveCompanion, (input) =>
          run(Effect.try({ try: () => companions.save(ctx, input), catch: invalid }).pipe(Effect.tap(() => changed))),
        );
        serve(app, accounts.deleteCompanion, (input) =>
          run(
            Effect.try({
              try: () => {
                companions.remove(ctx, input.id);
              },
              catch: invalid,
            }).pipe(
              Effect.tap(() => changed),
              Effect.as(ok),
            ),
          ),
        );
        serve(app, accounts.setTools, (input) =>
          run(
            Effect.try({
              try: () => {
                if (input.companion === 'agent') {
                  if (input.connectors)
                    throw new CompanionInvalid({ reason: "The agent's own chats have all its connectors." });
                  companions.setOwnTools(ctx, input.tools ?? []);
                } else {
                  const c = companions.find(ctx, input.companion);
                  if (!c) throw new CompanionInvalid({ reason: 'No such companion.' });
                  companions.save(ctx, {
                    id: c.id,
                    ...(input.tools ? { tools: input.tools } : {}),
                    ...(input.connectors ? { connectors: input.connectors } : {}),
                  });
                }
              },
              catch: invalid,
            }).pipe(
              Effect.tap(() => changed),
              Effect.as(ok),
            ),
          ),
        );
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
