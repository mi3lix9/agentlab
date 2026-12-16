// Install earlyoom when apt can, write its settings, and keep it enabled and running; a failure only warns.
import { Context, Effect, Layer } from 'effect';
import { Util, type Failed, type Plan, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import { files, render } from './utils/earlyoom.ts';

type Failure = Failed | TimeoutExpired;

// What it asks the machine
export interface EarlyoomHost {
  readonly installed: Effect.Effect<boolean, Failure>;
  readonly active: Effect.Effect<boolean, Failure>;
  readonly enabled: Effect.Effect<boolean, Failure>;
}

export interface SafeguardsEarlyoom {
  readonly host: EarlyoomHost;
  // `aptInstall` installs packages the way apply's base packages are
  readonly ensure: (
    plan: Plan,
    aptInstall: (packages: string[]) => Effect.Effect<void, Failure>,
  ) => Effect.Effect<void, Failure>;
}

export class SafeguardsEarlyoomService extends Context.Service<SafeguardsEarlyoomService, SafeguardsEarlyoom>()(
  'agentlab/safeguards/SafeguardsEarlyoomService',
) {
  static make(util: UtilApi, host: EarlyoomHost = SafeguardsEarlyoomService.host(util)): SafeguardsEarlyoom {
    const ensure = (
      plan: Plan,
      aptInstall: (packages: string[]) => Effect.Effect<void, Failure>,
    ): Effect.Effect<void, Failure> =>
      Effect.gen(function* ensuring() {
        if (!(yield* host.installed)) {
          yield* plan.change(
            'install earlyoom (kills a runaway before the host freezes)',
            null,
            aptInstall(['earlyoom']),
          );
        }
        const want = render();
        const changed = (yield* util.readText(files.config)) !== want;
        if (changed) {
          yield* plan.change(
            `write ${files.config}: act at 6% free memory, ours first, never the host's services`,
            null,
            util.writeIfChanged(files.config, want),
          );
        }
        if (plan.dry || !(yield* host.installed)) return;
        const step = !(yield* host.enabled) || !(yield* host.active) ? ['enable', '--now'] : changed ? ['restart'] : [];
        if (!step.length) return;
        yield* plan.change(
          `${step[0]} earlyoom`,
          null,
          Effect.gen(function* starting() {
            const [rc, out] = yield* util.run(['systemctl', ...step, 'earlyoom'], { check: false });
            const why = out.trim().split('\n').at(-1) || `exit ${rc}`;
            if (rc) yield* util.warn(`earlyoom not running (${why}): run sudo systemctl enable --now earlyoom`);
          }),
        );
      });
    return { host, ensure };
  }

  static host(util: UtilApi): EarlyoomHost {
    const state = (verb: string, want: string): Effect.Effect<boolean, Failure> =>
      Effect.map(util.run(['systemctl', verb, 'earlyoom'], { check: false }), ([, out]) => out.trim() === want);
    return {
      installed: Effect.gen(function* checking() {
        if (!(yield* util.which('dpkg'))) return true;
        const [, out] = yield* util.run(['dpkg', '-s', 'earlyoom'], { check: false });
        return out.includes('Status: install ok installed');
      }),
      active: state('is-active', 'active'),
      enabled: state('is-enabled', 'enabled'),
    };
  }

  static layer: Layer.Layer<SafeguardsEarlyoomService, never, Util> = Layer.effect(
    SafeguardsEarlyoomService,
    Effect.gen(function* made() {
      return SafeguardsEarlyoomService.of(SafeguardsEarlyoomService.make(yield* Util));
    }),
  );
}
