// What the dependency job left in <data>/state/deps (held.json, rolled-back.json and status.json), for the hub: the
// updates held back on the running release, and the job's last run. The job's own files (overlay, run.json, the base)
// are tree.service.ts's.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DepsRun, HeldUpdate } from '@agentlab/core/host';
import { liveHolds, pinsAt } from '@agentlab/platform/releases/held';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '@/core/host-context.ts';
import { CURRENT_RELEASE } from '@/core/utils/host-settings.ts';
import { depsRun, heldUpdates } from './utils/held.ts';

// A file's JSON, undefined when it is missing or damaged.
const jsonIn = (path: string): Effect.Effect<unknown> =>
  Effect.try({ try: () => JSON.parse(readFileSync(path, 'utf8')) as unknown, catch: () => undefined }).pipe(
    Effect.orElseSucceed(() => undefined),
  );

export class DepsHeldService extends Context.Service<
  DepsHeldService,
  {
    // `retryAt`: when the dependency job next looks (null: not scheduled)
    readonly held: (retryAt: number | null) => Effect.Effect<HeldUpdate[]>;
    readonly lastRun: Effect.Effect<DepsRun | null>;
  }
>()('agentlab/deps/DepsHeldService', {
  make: Effect.gen(function* make() {
    const host = yield* HostContext;
    const dir = join(host.paths.state, 'deps');
    return {
      held: (retryAt) =>
        Effect.all([jsonIn(join(dir, 'held.json')), jsonIn(join(dir, 'rolled-back.json'))]).pipe(
          Effect.map(([held, rolled]) =>
            heldUpdates(liveHolds(held, CURRENT_RELEASE), rolled, pinsAt(CURRENT_RELEASE), retryAt),
          ),
        ),
      lastRun: jsonIn(join(dir, 'status.json')).pipe(Effect.map(depsRun)),
    };
  }),
}) {
  static readonly layer: Layer.Layer<DepsHeldService, never, HostContext> = Layer.effect(this, this.make);
}
