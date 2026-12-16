// One-time steps on the first start of the TypeScript hub, each recorded in <data>/.migrations.json once done, so a
// second start does nothing.
//
// Carried over as they are, with no step (the hub reads and writes them in the Python hub's bytes, names and modes):
// push/vapid.pem and push/<person>.json (web push key and subscriptions), notify/<person>.json and .log.json (Bark
// settings and history), inbox/<person>.json (snoozes), display.json, the secrets, and each companion's settings.json.
// Changed: each companion's config.db gains drizzle's journal (its tables are the Python hub's, unchanged), a copy of
// the Python file kept first in <companions>/<name>/.pre-ts-hub/<step>/config.db.
import { writeFileAtomicEffect } from '@agentlab/platform/files';
import { mkdir } from '@agentlab/platform/files/fs';
import type { FsError } from '@agentlab/platform/io/errors';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Layer } from 'effect';
import { RoutingRulesRepository } from '@/features/routing-rules/repository.ts';
import { RoutingRulesService } from '@/features/routing-rules/service.ts';
import { readObject } from '@/core/files.ts';

export const CONFIG_STEP = 'config-db-drizzle';

export interface MigrateEnv {
  data: string;
  companions: string;
}

export function migrationsFile(env: MigrateEnv): string {
  return join(env.data, '.migrations.json');
}

function done(env: MigrateEnv): Record<string, unknown> {
  return readObject(migrationsFile(env));
}

const record = (env: MigrateEnv, step: string): Effect.Effect<void, FsError> =>
  Effect.gen(function* recording() {
    const steps = { ...done(env), [step]: new Date().toISOString() };
    yield* mkdir(env.data, { recursive: true });
    yield* writeFileAtomicEffect(migrationsFile(env), `${JSON.stringify(steps, null, 2)}\n`);
  });

// The companions' folders that hold a config.db.
function configFolders(companions: string): string[] {
  let names: string[];
  try {
    names = readdirSync(companions);
  } catch {
    return [];
  }
  return names
    .filter((name) => !name.startsWith('.'))
    .map((name) => join(companions, name))
    .filter((folder) => {
      try {
        return statSync(join(folder, 'config.db')).isFile();
      } catch {
        return false;
      }
    });
}

// Runs the steps not done yet; returns the ones it ran.
export const migrate = (env: MigrateEnv): Effect.Effect<string[], FsError> =>
  Effect.gen(function* migrating() {
    const ran: string[] = [];
    if (!(CONFIG_STEP in done(env))) {
      const rules = yield* Effect.service(RoutingRulesService).pipe(
        Effect.provide(RoutingRulesService.layer.pipe(Layer.provide(RoutingRulesRepository.layer))),
      );
      for (const folder of configFolders(env.companions)) rules.upgrade(folder);
      yield* record(env, CONFIG_STEP);
      ran.push(CONFIG_STEP);
    }
    return ran;
  });
