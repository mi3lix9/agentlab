// A port: what issues need of the comments above them (the counts a card shows, the thread an issue shows). The
// comments feature provides it.
import type { Issue } from '@agentlab/core/docket';
import { Context, Layer, type Effect } from 'effect';

interface Api {
  readonly counts: (issues: string[]) => Effect.Effect<Map<string, number>>;
  readonly commentsOf: (issue: string, viewer?: string) => Effect.Effect<Issue['comments']>;
}

export class IssuesCommentsService extends Context.Service<IssuesCommentsService, Api>()(
  'agentlab/issues/IssuesCommentsService',
) {
  static readonly make = (api: Api): Api => api;

  static readonly layer = (api: Api): Layer.Layer<IssuesCommentsService> => Layer.succeed(this, this.make(api));
}
