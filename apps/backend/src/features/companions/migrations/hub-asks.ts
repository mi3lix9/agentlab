// The Python companion's asks the hub left in <data>/asks/<id>.json and nobody took yet (a type-less one is a task),
// queued once each as the hub's asks are now; each file is removed once queued (one it cannot read too, logged).
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HubAsk } from '@agentlab/core/hub-companion';
import { rm } from '@agentlab/platform/files/fs';
import { Effect } from 'effect';
import { MigrationFailed, whyOf } from '@/core/errors.ts';
import type { CompanionConfigApi } from '@/core/companion-config.ts';
import { take } from '@/features/companions/utils/asks.ts';

const STEP = 'ts-hub-asks';

function askFiles(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((n) => n.endsWith('.json')) // a half-written .tmp is not an ask
      .sort();
  } catch {
    return [];
  }
}

function readAsk(path: string): HubAsk {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  const { at: _at, ...rest } = raw;
  const shaped = 'type' in rest ? rest : { type: 'task', channel: '', ...rest, review: rest['review'] !== false };
  return HubAsk.parse(shaped);
}

export function migrateAsks(
  config: CompanionConfigApi,
  dir = join(config.COMP.dir, 'asks'),
): Effect.Effect<number, MigrationFailed> {
  const failing = (error: unknown): MigrationFailed => new MigrationFailed({ step: STEP, why: whyOf(error) });
  return Effect.gen(function* hubAsks() {
    let queued = 0;
    for (const name of yield* Effect.sync(() => askFiles(dir))) {
      const path = join(dir, name);
      const id = `python-${name.slice(0, -'.json'.length)}`;
      const read = yield* Effect.try({ try: () => readAsk(path), catch: (error) => error }).pipe(Effect.result);
      if (read._tag === 'Failure') {
        config.COMP.event('failed', `Could not read the hub ask ${name}`, { detail: String(read.failure), ok: false });
        yield* rm(path, { force: true }).pipe(Effect.mapError(failing));
        continue;
      }
      // a queue that can't take it fails the step: the file stays for the next start
      yield* Effect.tryPromise({ try: () => take(id, read.success), catch: failing });
      queued++;
      yield* rm(path, { force: true }).pipe(Effect.mapError(failing));
    }
    return queued;
  });
}
