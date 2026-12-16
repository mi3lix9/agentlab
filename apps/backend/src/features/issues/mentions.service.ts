// A port: what issues need of the mentions above them (the runs people asked of companions on an issue). The mentions
// feature provides it.
import type { Issue } from '@agentlab/core/docket';
import { Context, Layer, type Effect } from 'effect';

interface Api {
  readonly mentionsOf: (issue: string) => Effect.Effect<Issue['mentions']>;
}

export class IssuesMentionsService extends Context.Service<IssuesMentionsService, Api>()(
  'agentlab/issues/IssuesMentionsService',
) {
  static readonly make = (api: Api): Api => api;

  static readonly layer = (api: Api): Layer.Layer<IssuesMentionsService> => Layer.succeed(this, this.make(api));
}
