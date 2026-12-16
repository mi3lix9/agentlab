// What the rest of the hub calls the snoozes through: plain calls over the Effect service (entry/hub/layers.ts).
import type { Effect } from 'effect';
import type { WhichRow } from '@/features/inbox/errors.ts';

export interface InboxApi {
  snoozed(email: string): Record<string, number>; // {row key: until ms} for the rows still put off
  // puts the row off until `untilMs` (at most MAX_DAYS ahead); 0 or a time passed brings it back now
  snooze(email: string, key: string, untilMs: number): Effect.Effect<string, WhichRow>;
}
