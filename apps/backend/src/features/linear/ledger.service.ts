// An issue's sync state as its pushes and pulls end: the machine decides what each settles, this keeps it on the issue.
import { Context, Effect, Layer } from 'effect';
import { IssuesService } from '@/features/issues/index.ts';
import { moveSync, type SyncEvent } from './machine.ts';
import type { PushEnd } from './utils/types.ts';

export interface LinearLedgerApi {
  // a push ended: the machine decides what it settles (only the revision it read)
  readonly endPush: (issue: string, rev: number, ended: PushEnd) => Effect.Effect<void>;
  // a pull took the issue as Linear has it: one that failed to push is not in error any more
  readonly pulled: (issue: string) => Effect.Effect<void>;
}

export class LinearLedgerService extends Context.Service<LinearLedgerService, LinearLedgerApi>()(
  'agentlab/linear/LinearLedgerService',
) {
  static readonly make = Effect.gen(function* make() {
    const issues = yield* IssuesService;
    const settle = (issue: string, event: SyncEvent) =>
      Effect.gen(function* settle() {
        const row = yield* issues.byId(issue);
        // no state: the issue never touched Linear
        if (!row?.linearSync.state) return;
        const rev = yield* issues.revisionOf(issue);
        const { state, note } = moveSync(row.linearSync.state, { rev, note: row.linearSync.note }, event);
        if (state === row.linearSync.state && note === row.linearSync.note) return;
        yield* issues.saveLink(issue, { linearSync: { state, note } });
      });
    return {
      endPush: (issue, rev, ended) =>
        settle(issue, ended.ok ? { type: 'pushed', rev } : { type: 'failed', rev, note: ended.note }),
      pulled: (issue) => settle(issue, { type: 'pulled' }),
    } satisfies LinearLedgerService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make);
}
