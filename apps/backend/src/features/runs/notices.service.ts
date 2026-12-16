// A port: what the runs need of the notices above them (a person told of an ask or an assignment, the followers of an
// issue told that it closed). The inbox provides it, so the runs import none of it.
import type { Actor } from '@agentlab/core/docket-model';
import { Context, Layer, type Effect } from 'effect';
import type { BoardRow } from '@/features/boards/index.ts';
import type { IssueRow } from '@/features/issues/index.ts';

interface Api {
  readonly addNotice: (n: {
    person: string;
    board: BoardRow;
    issue: IssueRow;
    kind: 'ask' | 'assigned';
    by: Actor | string;
  }) => Effect.Effect<void>;
  // an issue moved into a done or canceled status (not from another of the same type): its followers are told
  readonly tellClosed: (
    issue: IssueRow,
    board: BoardRow,
    from: { type: string } | undefined,
    to: { type: string },
    by: string,
  ) => Effect.Effect<void>;
}

export class RunsNoticesService extends Context.Service<RunsNoticesService, Api>()('agentlab/runs/RunsNoticesService') {
  static readonly make = (api: Api): Api => api;

  static readonly layer = (api: Api): Layer.Layer<RunsNoticesService> => Layer.succeed(this, this.make(api));
}
