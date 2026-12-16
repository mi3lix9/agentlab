// A port: what comments need of the notices above them (who follows an issue, and a notice of a reply or a mention).
// The inbox provides it.
import type { Actor } from '@agentlab/core/docket-model';
import { Context, Layer, type Effect } from 'effect';
import type { BoardRow } from '@/features/boards/index.ts';
import type { IssueRow } from '@/features/issues/index.ts';

interface Api {
  readonly followers: (issue: string) => Effect.Effect<string[]>;
  // a notice for `person` of the comment (unless they wrote it themselves)
  readonly tell: (n: {
    person: string;
    board: BoardRow;
    issue: IssueRow;
    kind: 'reply' | 'mention';
    by: Actor | string;
    comment: string;
  }) => Effect.Effect<void>;
}

export class CommentsNoticesService extends Context.Service<CommentsNoticesService, Api>()(
  'agentlab/comments/CommentsNoticesService',
) {
  static readonly make = (api: Api): Api => api;

  static readonly layer = (api: Api): Layer.Layer<CommentsNoticesService> => Layer.succeed(this, this.make(api));
}
