// One T3 operation as its own evlog wide event (`t3.<action>`): its fields, its outcome and duration, and on failure
// why and how to fix it.
import { Effect, Option } from 'effect';
import { EvlogLogger, withLogger } from 'evlog/effect';
import type { T3Error } from './errors.ts';

// What an event names: ids, labels and counts, never a token, a credential or a chat's text.
export interface Fields {
  chat?: string;
  run?: string;
  project?: string;
  keys?: number;
  device?: string;
  label?: string;
  ttl?: string;
}

// Reads emit only when they fail: a poll reads every few seconds.
export function op<A, E extends T3Error>(
  action: string,
  fields: Fields,
  work: Effect.Effect<A, E>,
  emit: 'always' | 'onError' = 'always',
): Effect.Effect<A, E> {
  const told = (outcome: string, error?: E) =>
    Effect.flatMap(Effect.serviceOption(EvlogLogger), (log) =>
      Effect.sync(() => {
        if (Option.isNone(log)) return;
        log.value.set({ t3: { outcome } });
        if (error) log.value.error(error.cause, { t3: { tag: error._tag, why: error.why } });
      }),
    );
  return work.pipe(
    Effect.tap(() => told('ok')),
    Effect.tapError((e) => told(e._tag, e)),
    withLogger(`t3.${action}`, { fields: { t3: { action, ...fields } }, emit }),
  );
}
