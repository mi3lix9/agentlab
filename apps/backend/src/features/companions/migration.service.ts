// The companion's first start on what the Python companion left (migrations/first-start.ts): every step not done yet, in
// order; a step that fails stops the start (the next start tries it again).
import { join } from 'node:path';
import { Context, Effect, Layer } from 'effect';
import { CompanionConfig } from '@/core/companion-config.ts';
import type { MigrationFailed } from '@/core/errors.ts';
import { firstStartSteps, type Step } from './migrations/first-start.ts';

export interface CompanionsMigrationApi {
  readonly steps: readonly Step[];
  readonly backupDir: (step: string) => string;
  // the names of the steps it ran now
  readonly migrate: (steps?: readonly Step[]) => Effect.Effect<string[], MigrationFailed>;
}

export class CompanionsMigrationService extends Context.Service<CompanionsMigrationService, CompanionsMigrationApi>()(
  'agentlab/companions/CompanionsMigrationService',
  {
    make: Effect.gen(function* make() {
      const config = yield* CompanionConfig;
      const steps = firstStartSteps(config);
      const backupDir = (step: string): string => join(config.DATA, '.pre-ts', step);
      const migrate = (list: readonly Step[] = steps) =>
        Effect.gen(function* migrateSteps() {
          const ran: string[] = [];
          for (const step of list) {
            if (config.COMP.done(step.name)) continue;
            config.COMP.backupTo(join(backupDir(step.name), 'companion.db'));
            const n = yield* step.run;
            config.COMP.markDone(step.name, String(n));
            config.log.info(`migrated ${step.name}: ${n}`);
            ran.push(step.name);
          }
          return ran;
        });
      return { steps, backupDir, migrate };
    }),
  },
) {
  static readonly layer: Layer.Layer<CompanionsMigrationService, never, CompanionConfig> = Layer.effect(
    this,
    this.make,
  );
}
