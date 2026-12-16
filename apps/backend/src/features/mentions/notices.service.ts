// A port: what the mentions need of the notices above them (a person told that the companion they asked answered). The
// inbox provides it, so the mentions import none of it.
import type { Actor } from '@agentlab/core/docket-model';
import { Context, Layer, type Effect } from 'effect';
import type { BoardRow } from '@/features/boards/index.ts';
import type { IssueRow } from '@/features/issues/index.ts';

interface Api {
  // a reply notice for `person` of the comment the companion left (unless they wrote it themselves)
  readonly replied: (n: {
    person: string;
    board: BoardRow;
    issue: IssueRow;
    by: Actor | string;
    comment: string;
  }) => Effect.Effect<void>;
}

export class MentionsNoticesService extends Context.Service<MentionsNoticesService, Api>()(
  'agentlab/mentions/MentionsNoticesService',
) {
  static readonly make = (api: Api): Api => api;

  static readonly layer = (api: Api): Layer.Layer<MentionsNoticesService> => Layer.succeed(this, this.make(api));
}
