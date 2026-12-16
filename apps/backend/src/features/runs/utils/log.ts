// How the Docket core logs: one evlog wide event per unit of work (a tick, an effects drain, an owner's action), the
// fields below added with `set` as the unit learns them. Ids, keys, states and counts only: never a message's text, a
// prompt or a chat's contents.
import { Effect, Option } from 'effect';
import { EvlogLogger, set as setField } from 'evlog/effect';
import type { DocketError } from '@/features/runs/errors.ts';

export interface DocketFields {
  run: { id: string; attempt?: number };
  issue: { key: string };
  stage: { from?: string; to?: string };
  chat: { thread: string; purpose?: 'work' | 'review' };
  turn: { state: string; run?: string };
  decision: { event?: string; why?: string }; // the machine event applied, or why none was
  effect: { kind: string; key: string; lane: string; try?: number; outcome?: string };
  hold: string;
  next: { inMs: number | null }; // when the run is looked at again (null: on its owner's action)
}

export type Fields = { [K in keyof DocketFields]?: Partial<DocketFields[K]> };

// Adds fields to the unit's wide event (a no-op outside one).
export function set(fields: Fields): Effect.Effect<void> {
  return setField<Fields>(fields);
}

function errorOf(error: DocketError) {
  return { code: error.cause.code ?? '', why: error.cause.why ?? error.why, fix: error.cause.fix ?? '' };
}

// A failure the unit handled (it tries again later, holds the run or moves on): a warning, with its why and fix.
export function handled(error: DocketError, outcome: string): Effect.Effect<void> {
  return Effect.flatMap(Effect.serviceOption(EvlogLogger), (log) =>
    Effect.sync(() => {
      if (Option.isSome(log)) log.value.warn(outcome, { error: errorOf(error) });
    }),
  );
}

// A failure that ends the unit: the event's error, with its why and fix.
export function failed(error: DocketError): Effect.Effect<void> {
  return Effect.flatMap(Effect.serviceOption(EvlogLogger), (log) =>
    Effect.sync(() => {
      if (Option.isSome(log)) log.value.error(error.cause);
    }),
  );
}
