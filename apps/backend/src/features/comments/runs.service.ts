// A port: what comments need of the runs above them (the run an issue's comment may steer). The runs feature provides it.
import { Context, Layer, type Effect } from 'effect';
import type { RunRow } from '@/core/utils/docket-runs.ts';
import type { IssueRow } from '@/features/issues/index.ts';

interface Api {
  readonly runOf: (issue: IssueRow) => Effect.Effect<RunRow | undefined>;
  // the agent's owner's comment as a steer request of the run: its id
  readonly steer: (run: string, by: string, comment: string) => Effect.Effect<string>;
}

export class CommentsRunsService extends Context.Service<CommentsRunsService, Api>()(
  'agentlab/comments/CommentsRunsService',
) {
  static readonly make = (api: Api): Api => api;

  static readonly layer = (api: Api): Layer.Layer<CommentsRunsService> => Layer.succeed(this, this.make(api));
}
