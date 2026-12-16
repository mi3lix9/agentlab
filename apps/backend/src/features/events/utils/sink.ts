// The events service as the plain calls the host's checks make (`host.events`): each runs its effect at once, on the
// entry's runner.
import type { EventSink } from '@/core/host-context.ts';
import type { RunApi } from '@/core/runner.ts';
import type { EventsService } from '@/features/events/service.ts';

export function eventSink(service: EventsService['Service'], run: Pick<RunApi, 'sync'>): EventSink {
  return {
    record: (kind, title, detail, ok) => {
      run.sync(service.record(kind, title, detail, ok));
    },
    list: (kinds, limit) => run.sync(service.list(kinds, limit)),
    trim: () => {
      run.sync(service.trim);
    },
  };
}
