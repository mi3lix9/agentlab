// A companion's settings call as the companion serves it, over the companion.db in its folder: the real settings service
// (every value checked, versions, ifVersion), opened for the one call. For the hub's and the host's tests, whose fake
// companion takes `settings` this way.
import { openCompanionDb, type Field } from '@agentlab/platform/companion';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from '#backend/src/core/database.ts';
import {
  CompanionsSettingsRepository,
  CompanionsSettingsService,
  type SettingsChange,
} from '#backend/src/features/companions/index.ts';

export interface Patched {
  version?: number;
  refused?: { status: 409 | 422; message: string };
}

export async function patchCompanionSettings(folder: string, change: SettingsChange, app?: string): Promise<Patched> {
  let schema: Field[] = [];
  try {
    schema = JSON.parse(readFileSync(join(folder, 'settings-schema.json'), 'utf8')) as Field[];
  } catch {
    // a companion that never ran has no schema: every key is refused
  }
  const { db, client } = openCompanionDb(join(folder, 'companion.db'));
  const layer = CompanionsSettingsService.layer({ dir: folder, schema, ...(app ? { app } : {}) }).pipe(
    Layer.provide(CompanionsSettingsRepository.layer),
    Layer.provide(Database.layer(Object.assign(db, { $client: client }))),
  );
  const runtime = ManagedRuntime.make(layer);
  try {
    const done = await runtime.runPromise(
      Effect.flatMap(Effect.service(CompanionsSettingsService), (s) =>
        s.patch(change).pipe(
          Effect.match({
            onSuccess: (version) => ({ version }),
            onFailure: (e): Patched => ({
              refused: { status: e._tag === 'CompanionSettingsChanged' ? 409 : 422, message: e.message },
            }),
          }),
        ),
      ),
    );
    return done;
  } finally {
    await runtime.dispose();
    client.close();
  }
}

// The settings a companion's table holds, as the companion left them.
export function storedSettings(folder: string): Record<string, unknown> {
  const { client } = openCompanionDb(join(folder, 'companion.db'));
  try {
    const rows = client.query('select key, value from settings').all() as { key: string; value: string }[];
    return Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value) as unknown]));
  } finally {
    client.close();
  }
}

// Settings the companion had written itself (version 1, by the companion).
export function seedSettings(folder: string, values: Record<string, unknown>): void {
  const { client } = openCompanionDb(join(folder, 'companion.db'));
  try {
    const put = client.query(
      'insert or replace into settings (key, value, version, updated_ms, by) values (?, ?, 1, 0, ?)',
    );
    for (const [key, value] of Object.entries(values)) put.run(key, JSON.stringify(value), 'companion');
  } finally {
    client.close();
  }
}
