// A port: what issues need of the notices above them (the people who follow an issue that closed are told). The inbox
// provides it.
import { Context, Layer, type Effect } from 'effect';
import type { BoardRow } from '@/features/boards/index.ts';
import type { IssueRow } from './utils/types.ts';

interface Api {
  // an issue moved into a done or canceled status (not from another of the same type): its followers are told
  readonly tellClosed: (
    issue: IssueRow,
    board: BoardRow,
    from: { type: string } | undefined,
    to: { type: string },
    by: string,
  ) => Effect.Effect<void>;
}

export class IssuesNoticesService extends Context.Service<IssuesNoticesService, Api>()(
  'agentlab/issues/IssuesNoticesService',
) {
  static readonly make = (api: Api): Api => api;

  static readonly layer = (api: Api): Layer.Layer<IssuesNoticesService> => Layer.succeed(this, this.make(api));
}
