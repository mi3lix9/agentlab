// What the agents ask of their companions, from the request folders in their homes (one look a second): each request
// is taken out first (it may hold a secret), checked, queued as a job or answered at once.
import type { Request } from '@agentlab/platform/requests';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '@/core/host-context.ts';
import { failing, type CheckFailed } from '@/core/errors.ts';
import { intake } from './utils/requests.ts';

export type QueueRequest = (agent: string, request: Request, legacy?: string) => Promise<unknown>;

export class CompanionsRequestsService extends Context.Service<
  CompanionsRequestsService,
  { readonly intake: (queue: QueueRequest) => Effect.Effect<void, CheckFailed> }
>()('agentlab/companions/CompanionsRequestsService', {
  make: Effect.gen(function* make() {
    const host = yield* HostContext;
    return {
      intake: (queue) => Effect.tryPromise({ try: () => intake(host, queue), catch: failing('agent requests') }),
    };
  }),
}) {
  static readonly layer: Layer.Layer<CompanionsRequestsService, never, HostContext> = Layer.effect(this, this.make);
}
