// The dependency upgrade (the host's daily `deps-upgrade` job): versions past their grace period tried together in a
// sandbox, accepted into the next release when the checks pass, held back with why when they do not. The hub reads what
// it held back, and its last run, through `held`.
import type { DepsRun, HeldUpdate } from '@agentlab/core/host';
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import type { HostContext } from '@/core/host-context.ts';
import { CheckFailed } from '@/core/errors.ts';
import { DepsHeldService } from './held.service.ts';
import { DepsUpgradeService } from './upgrade.service.ts';
import { failureText, type Advanced, type DepsEnv } from './utils/upgrade.ts';

export class DepsService extends Context.Service<
  DepsService,
  {
    readonly upgrade: (env: DepsEnv) => Effect.Effect<Advanced, CheckFailed>;
    readonly held: (retryAt: number | null) => Effect.Effect<{ held: HeldUpdate[]; run: DepsRun | null }>;
  }
>()('agentlab/deps/DepsService', {
  make: Effect.gen(function* make() {
    const upgrading = yield* DepsUpgradeService;
    const held = yield* DepsHeldService;
    return {
      upgrade: (env) =>
        upgrading.upgrade(env).pipe(
          Effect.mapError((error) => new CheckFailed({ check: 'deps upgrade', why: `Error: ${failureText(error)}` })),
          wide('host.deps.upgrade'),
        ),
      held: (retryAt) => Effect.all({ held: held.held(retryAt), run: held.lastRun }, { concurrency: 'unbounded' }),
    };
  }),
}) {
  static readonly layer: Layer.Layer<DepsService, never, HostContext> = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(DepsUpgradeService.layer, DepsHeldService.layer)),
  );
}
