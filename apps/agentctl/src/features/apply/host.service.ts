// What apply does about the host's own units: the firewall, the watcher and throttle, and the HTTPS step.
import { Context, Effect, Layer } from 'effect';
import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Cluster } from '@/core/config.ts';
import { REPO, Util, type Plan, type UtilApi } from '@/core/util.ts';
import { HttpsNotReady, NetworkSetupService, type NetworkSetup } from '@/features/network/index.ts';
import { install } from '@/features/setup/index.ts';
import { FIREWALL_UNIT, HOST_SERVICES, type ApplyFailure } from './utils/applied.ts';
import { failing } from './utils/steps.ts';

type Step = Effect.Effect<void, ApplyFailure>;

export interface ApplyHost {
  // loads the firewall rules when apply changed them
  readonly firewall: (changed: string[], plan: Plan) => Step;
  // when the host programs' code last changed: the newest source of apps/backend and the packages it runs on
  readonly codeChangedAt: (folders?: string[]) => Effect.Effect<number>;
  // when the unit last started (epoch), or null when it isn't running
  readonly startedAt: (unit: string) => Effect.Effect<number | null, ApplyFailure>;
  // when the launcher switched `current` to the release this code runs from; null when this isn't the current release
  readonly releaseSwitchedAt: (release?: string, repo?: string) => Effect.Effect<number | null>;
  // restarts the watcher and throttle if they started before their code last changed
  readonly hostServices: (plan: Plan, changed?: number) => Step;
  // the next HTTPS step; a known gap is a warning, HTTPS stays and apply carries on
  readonly finishHttps: (cfg: Cluster, plan: Plan) => Step;
}

export class ApplyHostService extends Context.Service<ApplyHostService, ApplyHost>()(
  'agentlab/apply/ApplyHostService',
) {
  static make(util: UtilApi, setup: NetworkSetup): ApplyHost {
    const firewall = (changed: string[], plan: Plan): Step =>
      Effect.gen(function* loading() {
        if (!changed.includes('firewall/agentlab.nft')) return;
        const [rc] = yield* util.run(['systemctl', 'is-enabled', FIREWALL_UNIT], { check: false });
        if (rc === 0) yield* plan.change('load the firewall rules', ['systemctl', 'restart', FIREWALL_UNIT]);
        else
          yield* util.warn(
            `${FIREWALL_UNIT} is not installed: agents are not firewalled until \`agentctl install\` runs`,
          );
      });

    const codeChangedAt = (
      folders: string[] = [join(REPO, 'apps', 'backend'), join(REPO, 'packages')],
    ): Effect.Effect<number> =>
      Effect.sync(() => {
        let newest = 0;
        const walk = (dir: string): void => {
          let names: string[];
          try {
            names = readdirSync(dir);
          } catch {
            return;
          }
          for (const n of names) {
            if (n === 'node_modules' || n === 'test' || n.endsWith('.test.ts')) continue;
            const p = join(dir, n);
            const st = statSync(p);
            if (st.isDirectory()) walk(p);
            else if (n.endsWith('.ts')) newest = Math.max(newest, st.mtimeMs / 1000);
          }
        };
        for (const f of folders) walk(f);
        return newest;
      });

    const startedAt = (unit: string): Effect.Effect<number | null, ApplyFailure> =>
      Effect.gen(function* started() {
        const [active] = yield* util.run(['systemctl', 'is-active', '-q', unit], { check: false });
        if (active !== 0) return null;
        const [rc, out] = yield* util.run(
          ['systemctl', 'show', '--timestamp=unix', '-p', 'ActiveEnterTimestamp', '--value', unit],
          { check: false },
        );
        return rc === 0 && out.trim().startsWith('@') ? Number(out.trim().slice(1)) : null;
      });

    const releaseSwitchedAt = (release: string = install.RELEASE, repo: string = REPO): Effect.Effect<number | null> =>
      Effect.sync(() => {
        try {
          if (realpathSync(release) !== realpathSync(repo)) return null;
          return lstatSync(release).mtimeMs / 1000;
        } catch {
          return null;
        }
      });

    const hostServices = (plan: Plan, changed?: number): Step =>
      Effect.gen(function* restarting() {
        const since = changed ?? (yield* releaseSwitchedAt()) ?? (yield* codeChangedAt());
        for (const unit of HOST_SERVICES) {
          const started = yield* startedAt(unit);
          if (started !== null && started < since)
            yield* plan.change(`restart ${unit} onto its new code`, ['systemctl', 'restart', unit]);
        }
      });

    const finishHttps = (cfg: Cluster, plan: Plan): Step =>
      setup.finishHttps(cfg, plan).pipe(
        Effect.catchIf(
          (error): error is HttpsNotReady => error instanceof HttpsNotReady,
          (error) => util.warn(`HTTPS is not ready: ${error.message}`),
        ),
        failing,
      );

    return { firewall, codeChangedAt, startedAt, releaseSwitchedAt, hostServices, finishHttps };
  }

  static layer: Layer.Layer<ApplyHostService, never, Util | NetworkSetupService> = Layer.effect(
    ApplyHostService,
    Effect.gen(function* made() {
      return ApplyHostService.of(ApplyHostService.make(yield* Util, yield* NetworkSetupService));
    }),
  );
}
