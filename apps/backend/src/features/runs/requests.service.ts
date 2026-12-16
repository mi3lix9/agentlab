// What happens to a request after it is made: its dispatch job's tries (sent, missed, refused for good, tried again),
// and what the agent's reports show of it (done).
import { Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import type { DispatchData } from '@/core/utils/docket-jobs.ts';
import type { RequestEvent } from './request.machine.ts';
import { settled, takes } from './utils/requests.ts';
import type { RunRow } from './utils/rows.ts';
import type { RequestRow } from './view.repository.ts';
import { RunsViewService } from './view.service.ts';

export class RunsRequestsService extends Context.Service<
  RunsRequestsService,
  {
    // the stop of a run its issue was taken off the agent for, which waits for the agent's owner's yes
    readonly waitingStop: (runId: string) => Effect.Effect<RequestRow | undefined>;
    // the agent has the call
    readonly sent: (d: DispatchData) => Effect.Effect<void>;
    // a try did not get through, and the call is tried again: why, for the card of a run its agent has not got
    readonly missed: (d: DispatchData, why: string) => Effect.Effect<void>;
    // the call gave up: every try failed, or its agent refused it for good
    readonly refused: (d: DispatchData, why: string) => Effect.Effect<RequestRow | undefined>;
    // the hub tried a refused call again: the same request goes back in line, as its job does
    readonly retried: (d: DispatchData) => Effect.Effect<RequestRow | undefined>;
    // a report was taken: what the agent shows it did of the run's open requests is done
    readonly settle: (before: RunRow, after: RunRow) => Effect.Effect<void>;
  }
>()('agentlab/runs/RunsRequestsService') {
  static readonly make = Effect.gen(function* make() {
    const { now } = yield* DocketBase;
    const views = yield* RunsViewService;
    const requestOf = (d: DispatchData) =>
      d.call === 'runMention' || !d.request ? undefined : views.request(d.request);
    return {
      waitingStop: (runId) =>
        Effect.sync(() =>
          views
            .pending(runId)
            .findLast((r) => r.kind === 'stop' && r.state === 'queued' && r.payload.waitsOwner === true),
        ),
      sent: (d) =>
        Effect.sync(() => {
          const request = requestOf(d);
          const event: RequestEvent = { type: 'sent', atMs: now() };
          if (request && takes(request, event)) views.move(request.id, event);
        }),
      missed: (d, why) =>
        Effect.sync(() => {
          const request = requestOf(d);
          const event: RequestEvent = { type: 'missed', why };
          if (request && takes(request, event)) views.move(request.id, event);
        }),
      refused: (d, why) =>
        Effect.sync(() => {
          const request = requestOf(d);
          const event: RequestEvent = { type: 'refused', why };
          if (!request || !takes(request, event)) return undefined;
          return views.move(request.id, event);
        }),
      retried: (d) =>
        Effect.sync(() => {
          const request = requestOf(d);
          const event: RequestEvent = { type: 'retried' };
          if (!request || !takes(request, event)) return undefined;
          views.move(request.id, event);
          return request;
        }),
      settle: (before, after) =>
        Effect.sync(() => {
          for (const { id, event } of settled(before, after, views.pending(after.id))) views.move(id, event);
        }),
    } satisfies RunsRequestsService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(RunsViewService.layer));
}
