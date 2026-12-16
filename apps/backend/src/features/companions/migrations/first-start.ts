// The first start after the Python companion: what was in flight there becomes jobs, once. companion.db's rows, the
// secrets, the GOWA session, Telegram's offset (tg:*) and WhatsApp's rows (wa:*) are read as Python left them and need
// no step. Each step runs once (a meta row), after a copy of companion.db in <data>/.pre-ts/<step>/, and is written
// to be safe to run again should it stop half way (every job it queues has a deterministic id).
import { Effect } from 'effect';
import type { CompanionConfigApi } from '@/core/companion-config.ts';
import { MigrationFailed } from '@/core/errors.ts';
import { outbox } from '@/features/outbox/index.ts';
import { reviewing as reviews } from '@/features/reviews/index.ts';
import { tasking as tasks } from '@/features/tasks/index.ts';
import { migrateAsks } from './hub-asks.ts';

export interface Step {
  name: string;
  run: Effect.Effect<number, MigrationFailed>; // -> how many items it carried over
}

const carried = (name: string, run: () => Promise<number>): Step => ({
  name,
  run: Effect.tryPromise({
    try: run,
    catch: (error) => new MigrationFailed({ step: name, why: error instanceof Error ? error.message : String(error) }),
  }),
});

export function firstStartSteps(config: CompanionConfigApi): readonly Step[] {
  return [
    carried('ts-review-queue', () => reviews.migrateQueued()),
    carried('ts-turns', async () => (await tasks.migrateTurns()).length),
    carried('ts-outbox', async () => (await outbox.migrateUnsent()).length),
    { name: 'ts-hub-asks', run: migrateAsks(config) },
  ];
}
