// A port: what the runs need of the mentions above them (a mention's call tried again from the hub goes back in line).
// The mentions feature provides it, so the runs import none of it.
import { Context, Layer, type Effect } from 'effect';
import type { DispatchData } from '@/core/utils/docket-jobs.ts';

interface Api {
  readonly retrying: (d: Extract<DispatchData, { call: 'runMention' }>) => Effect.Effect<void>;
}

export class RunsMentionsService extends Context.Service<RunsMentionsService, Api>()(
  'agentlab/runs/RunsMentionsService',
) {
  static readonly make = (api: Api): Api => api;

  static readonly layer = (api: Api): Layer.Layer<RunsMentionsService> => Layer.succeed(this, this.make(api));
}
