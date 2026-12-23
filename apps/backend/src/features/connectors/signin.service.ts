// The keeper of the connectors' OAuth sign-ins (utils/signin.ts) on what the Accounts app gives it: runs.db's rows, the
// shared pool, the agent's queue; its check is the job `connector-signin` of the agent's worker.
import { Context, Effect, Layer } from 'effect';
import { handle, type Handler } from '@agentlab/platform/queue';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { statOf } from '@/core/files.ts';
import { AgentQueue } from '@/core/queue.ts';
import { ConnectorsMcpService } from './mcp.service.ts';
import { ConnectorsSigninRepository } from './signin.repository.ts';
import { SigninKeeper } from './utils/signin.ts';
import { bullSigninJobs, signinCheck } from './utils/signin-job.ts';

export class ConnectorsSigninService extends Context.Service<
  ConnectorsSigninService,
  {
    readonly keeper: SigninKeeper;
    // the check's handler for the agent queue's worker
    readonly handlers: readonly Handler[];
    // every signed-in OAuth connector is on its schedule, every other one is off it
    readonly sync: Effect.Effect<void>;
  }
>()('agentlab/connectors/ConnectorsSigninService', {
  make: Effect.gen(function* make() {
    const ctx = yield* AgentCtx;
    const { store } = yield* ConnectorsSigninRepository;
    const mcp = yield* ConnectorsMcpService;
    const queue = yield* AgentQueue;
    const keeper = SigninKeeper.make({
      ctx,
      store,
      mcp,
      jobs: bullSigninJobs(queue),
      mtimeMs: (file) => statOf(file).mtimeMs,
    });
    return {
      keeper,
      handlers: [
        handle(signinCheck, async ({ server }) => {
          await keeper.check(server);
        }),
      ],
      sync: Effect.promise(() => keeper.sync()),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(ConnectorsSigninRepository.layer),
    Layer.provide(ConnectorsMcpService.layer),
  );
}
