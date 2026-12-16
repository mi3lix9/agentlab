// Each person's snoozed Needs-you rows: out of their inbox until then, still waiting (the counts keep them). Only
// snoozing: nothing here answers a decision.
import { emailKey } from '@agentlab/core/person-rules';
import { Context, Effect, Layer } from 'effect';
import { HubBase } from '@/core/base.ts';
import { WhichRow } from './errors.ts';
import { InboxRepository } from './repository.ts';

export const MAX_DAYS = 7; // the furthest "later" a row can be put off
const DAY_MS = 86_400_000;

export class InboxService extends Context.Service<
  InboxService,
  {
    // {row key: until ms} for the rows still put off
    readonly snoozed: (email: string) => Effect.Effect<Record<string, number>>;
    // puts the row off until `untilMs` (at most MAX_DAYS ahead); 0 or a time passed brings it back now
    readonly snooze: (email: string, key: string, untilMs: number) => Effect.Effect<string, WhichRow>;
  }
>()('agentlab/inbox/InboxService', {
  make: Effect.gen(function* make() {
    const { now } = yield* HubBase;
    const repo = yield* InboxRepository;
    return {
      snoozed: (email) => repo.snoozed(emailKey(email), now()),
      snooze: (email, key, untilMs) =>
        Effect.gen(function* snooze() {
          if (!key || key.length > 300) return yield* new WhichRow({ message: 'Which row?' });
          const who = emailKey(email);
          const at = Math.min(untilMs, now() + MAX_DAYS * DAY_MS);
          if (at > now()) yield* repo.put(who, key, at);
          else yield* repo.remove(who, key);
          yield* repo.clearPassed(now());
          return at > now() ? 'Put off for later.' : 'Back in your inbox.';
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(InboxRepository.layer));
}
