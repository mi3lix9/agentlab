// The activity log's rules: a line per thing the host did or saw, newest first when read, kept to the last
// EVENTS_KEPT lines. Everything that writes one (the host's checks, its API for agentctl) goes through record.
import type { Event } from '@agentlab/core/host';
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import { EventsLogService } from './log.service.ts';

export class EventsService extends Context.Service<
  EventsService,
  {
    readonly record: (kind: string, title: string, detail?: string, ok?: boolean) => Effect.Effect<void>;
    readonly list: (kinds?: readonly string[], limit?: number) => Effect.Effect<Event[]>;
    readonly trim: Effect.Effect<void>;
  }
>()('agentlab/events/EventsService', {
  make: Effect.gen(function* make() {
    const log = yield* EventsLogService;
    return {
      record: (kind, title, detail = '', ok = true) =>
        log.append({ kind, title, detail, ok }).pipe(wide('host.events.record', { event: { kind, ok } })),
      list: (kinds, limit = 200) => log.recent(kinds, limit),
      trim: log.trim,
    };
  }),
}) {
  static readonly layer: Layer.Layer<EventsService, never, EventsLogService> = Layer.effect(this, this.make);
}
