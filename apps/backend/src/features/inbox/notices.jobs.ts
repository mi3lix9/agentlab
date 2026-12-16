// The notices' job (queue 'docket', defined in core/utils/docket-jobs.ts): `InboxNoticesJobs` is what a notify job does
// when it runs: the hub hears of the notice (counts and identifiers only), with how many the person has unread.
import { invoke } from '@agentlab/core';
import { notify } from '@agentlab/core/docket-notify';
import { Context, Effect, Layer } from 'effect';
import type { NotifyData } from '@/core/utils/docket-jobs.ts';
import { InboxNoticesService } from './notices.service.ts';
import { InboxHubAddress } from './utils/hub.ts';

const HUB_TIMEOUT_MS = 15_000;

export class InboxNoticesJobs extends Context.Service<
  InboxNoticesJobs,
  { readonly notify: (d: NotifyData) => Effect.Effect<void, unknown> }
>()('agentlab/inbox/InboxNoticesJobs') {
  static readonly make = Effect.gen(function* make() {
    const notices = yield* InboxNoticesService;
    const hub = yield* InboxHubAddress;
    return {
      notify: (d) =>
        Effect.gen(function* notified() {
          const unread = yield* notices.unreadOf(d.person);
          yield* Effect.tryPromise({
            try: () =>
              invoke(
                notify,
                { person: d.person, kind: d.kind, issue: d.issue, board: d.board, unread },
                { base: hub.base, timeoutMs: HUB_TIMEOUT_MS },
              ),
            catch: (error) => error,
          });
        }),
    } satisfies InboxNoticesJobs['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(InboxNoticesService.layer));
}
