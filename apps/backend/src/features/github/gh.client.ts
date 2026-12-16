// The agent's own `gh` sign-in: one `gh` call in its workspace, as Docket's runs and the watches make it.
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { Runner } from '@/core/runner.ts';

const GH_TIMEOUT_MS = 120_000;

export interface GhAnswer {
  readonly code: number;
  readonly out: string; // what it printed, else what it said on stderr
}

export class GithubGhClient extends Context.Service<
  GithubGhClient,
  {
    readonly run: (args: readonly string[]) => Effect.Effect<GhAnswer>;
    // the same for the callers that still run on promises (the runs' and the watches' deps)
    readonly promise: (args: string[]) => Promise<GhAnswer>;
  }
>()('agentlab/github/GithubGhClient', {
  make: Effect.gen(function* make() {
    const ctx = yield* AgentCtx;
    const runner = yield* Runner;
    const run = (args: readonly string[]) =>
      Effect.promise(async () => {
        const r = await ctx.sh.exec(['gh', ...args], { cwd: ctx.env.workspace, timeoutMs: GH_TIMEOUT_MS });
        return { code: r.code, out: (r.stdout || r.stderr).trim() };
      });
    return { run, promise: (args) => runner.promise(run(args)) };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
