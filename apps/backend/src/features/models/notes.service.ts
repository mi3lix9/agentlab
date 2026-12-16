// Rewrites the agent's CLAUDE.md and AGENTS.md notes (agent-config notes); a failure is only logged by the caller.
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { shQuote } from '@/core/shell.ts';

export class ModelsNotesService extends Context.Service<
  ModelsNotesService,
  { readonly refresh: Effect.Effect<void> }
>()('agentlab/models/ModelsNotesService', {
  make: Effect.succeed({ refresh: Effect.void }),
}) {
  // refreshing the notes is `refresh`, run by the app that owns the agent's files
  static layer(refresh: () => Promise<void>): Layer.Layer<ModelsNotesService> {
    return Layer.succeed(ModelsNotesService, { refresh: Effect.promise(refresh) });
  }

  // the agent's: `agent-config notes <agent>` in its shell
  static readonly live = Layer.effect(
    this,
    Effect.gen(function* live() {
      const ctx = yield* AgentCtx;
      return {
        refresh: Effect.promise(async () => {
          const r = await ctx.sh.run(`agent-config notes ${shQuote(ctx.env.agentId)}`);
          if (r.code) ctx.log.warn('the agent notes were not updated:', r.out.slice(0, 200));
        }),
      };
    }),
  );
}
