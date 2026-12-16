// A port: what comments need of the mentions above them (a companion asked in a thread, and the one asked last). The
// mentions feature provides it.
import { Context, Layer, type Effect } from 'effect';
import type { BoardRow } from '@/features/boards/index.ts';
import type { IssueRow } from '@/features/issues/index.ts';
import type { CommentRow } from './utils/types.ts';

interface Api {
  // the companion `agent` (or its own chats, with none) is asked in the comment's thread, as `by`
  readonly ask: (a: {
    issue: IssueRow;
    board: BoardRow;
    comment: CommentRow;
    root: string;
    agent: string;
    companion: string;
    by: string;
  }) => Effect.Effect<void>;
  // the last run a person asked in a thread
  readonly lastAsked: (
    issue: string,
    root: string,
    by: string,
  ) => Effect.Effect<{ agent: string; companion: string } | undefined>;
}

export class CommentsMentionsService extends Context.Service<CommentsMentionsService, Api>()(
  'agentlab/comments/CommentsMentionsService',
) {
  static readonly make = (api: Api): Api => api;

  static readonly layer = (api: Api): Layer.Layer<CommentsMentionsService> => Layer.succeed(this, this.make(api));
}
