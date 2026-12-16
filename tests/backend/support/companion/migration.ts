// The companion's first-start migration over the test companion's config, with its plain forms (a test awaits `migrate`).
import { Effect, Layer } from 'effect';
import { CompanionConfig } from '#backend/src/core/companion-config.ts';
import { CompanionsMigrationService, type Step } from '#backend/src/features/companions/index.ts';
import { config } from './env.ts';

const service = Effect.service(CompanionsMigrationService).pipe(
  Effect.provide(CompanionsMigrationService.layer.pipe(Layer.provide(Layer.succeed(CompanionConfig, config)))),
);

export const migration = Effect.runSync(service);
export const STEPS = migration.steps;
export const backupDir = migration.backupDir;
export const migrate = (steps?: readonly Step[]): Promise<string[]> => Effect.runPromise(migration.migrate(steps));
