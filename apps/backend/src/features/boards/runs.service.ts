// A port: what boards need of the runs above them (the runs of a deleted board's issues, and the pipeline looking at a
// board's ready issues once its settings changed). The runs feature provides it.
import { Context, Layer, type Effect } from 'effect';
import type { RunRow } from '@/core/utils/docket-runs.ts';

interface Api {
  readonly ofIssues: (issues: string[]) => Effect.Effect<RunRow[]>;
  readonly pickUp: (board: string) => Effect.Effect<void>;
}

export class BoardsRunsService extends Context.Service<BoardsRunsService, Api>()('agentlab/boards/BoardsRunsService') {
  static readonly make = (api: Api): Api => api;

  static readonly layer = (api: Api): Layer.Layer<BoardsRunsService> => Layer.succeed(this, this.make(api));
}
