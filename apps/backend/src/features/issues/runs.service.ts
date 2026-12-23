// A port: what issues need of the runs above them (the rules a change of an issue sets off, and what a card shows of its
// run). The runs feature provides it, so issues import none of it.
import type { MoveCause, StatusRole } from '@agentlab/core/docket-model';
import { Context, Layer, type Effect } from 'effect';
import type { RunRow } from '@/core/utils/docket-runs.ts';
import type { BoardRow, Who } from '@/features/boards/index.ts';
import type { PendingStart } from './schema.ts';
import type { IssueRow } from './utils/types.ts';

interface Api {
  readonly runOf: (issue: IssueRow) => Effect.Effect<RunRow | undefined>;
  readonly runsOf: (list: Pick<IssueRow, 'id' | 'board' | 'status'>[]) => Effect.Effect<Map<string, RunRow>>;
  // a run as its agent last reported it, with no request shown over it
  readonly reported: (runId: string) => Effect.Effect<RunRow | undefined>;
  readonly waitingOnAll: (issueIds: string[]) => Effect.Effect<Map<string, string[]>>;
  readonly startWhy: (about: NonNullable<PendingStart['about']>) => Effect.Effect<string>;
  readonly slotsAhead: (issue: IssueRow) => Effect.Effect<number>;
  readonly waitsOn: (
    issue: IssueRow,
    run: RunRow | undefined,
    viewer: string,
    board: BoardRow,
  ) => Effect.Effect<'' | 'you' | 'someone' | 'stuck'>;
  readonly assigned: (
    before: IssueRow,
    after: IssueRow,
    board: BoardRow,
    by: Who,
    cause?: MoveCause,
  ) => Effect.Effect<void>;
  readonly moved: (
    issue: IssueRow,
    board: BoardRow,
    role: StatusRole | null,
    by: Who,
    cause?: MoveCause,
  ) => Effect.Effect<void>;
  readonly archived: (issue: IssueRow, by: Who) => Effect.Effect<void>;
  readonly stopRun: (issue: IssueRow, by: string, why: string) => Effect.Effect<void>;
  readonly unblocked: (issueId: string) => Effect.Effect<void>;
  readonly pickUp: (boardId: string) => Effect.Effect<void>;
}

export class IssuesRunsService extends Context.Service<IssuesRunsService, Api>()('agentlab/issues/IssuesRunsService') {
  static readonly make = (api: Api): Api => api;

  static readonly layer = (api: Api): Layer.Layer<IssuesRunsService> => Layer.succeed(this, this.make(api));
}
