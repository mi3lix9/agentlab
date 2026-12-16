// Where a run of an issue can go back to: the chat an earlier run (or this one, before it was queued again) holds its
// plan in, while T3 still has it. A run goes back to it, never to a new chat that must plan again.
import { Effect } from 'effect';
import type { Resumable } from '@agentlab/core/docket-model';
import { RunsRepository } from '@/features/runs/repository.ts';
import {
  approvedIn,
  branchOf,
  factsFrom,
  isOver,
  planChatOf,
  resumeTo,
  type Dispatch,
  type Earlier,
  type Loaded,
} from './pipeline.ts';
import type { T3Unreachable } from '@/features/runs/errors.ts';
import { T3 } from '@/features/runs/utils/services.ts';

export function earlier(
  runId: string,
  dispatch: Dispatch,
): Effect.Effect<Earlier | undefined, T3Unreachable, RunsRepository | T3> {
  return Effect.gen(function* earlier() {
    const t3 = yield* T3;
    const { issue } = dispatch;
    const rows = yield* (yield* RunsRepository).ofIssue(
      runId,
      { id: issue.id, board: issue.board.id, identifier: issue.identifier },
      dispatch.earlier,
    );
    for (const r of rows) {
      if (r.stage === 'merged' || (r.runId !== runId && !isOver(r.stage as never))) continue;
      const facts = factsFrom(r.facts);
      const thread = facts.plan.length ? planChatOf(r.chats) : '';
      if (!thread || facts.ended === 'plan declined') continue;
      const turn = yield* t3.turn(thread);
      if (turn.state === 'none' || turn.gone) continue;
      const branch = facts.branch || branchOf(r.dispatch.issue); // the branch its chat's worktree is on
      return { thread, facts: { ...facts, branch }, approved: approvedIn(facts) };
    }
    return undefined;
  });
}

const RESUMABLE = { plan: 'plan', work: 'approved', review: 'review' } as const;

// What an over run's issue can be taken back to, if T3 still has the chat of its plan.
export function resumableOf(
  runId: string,
  dispatch: Dispatch,
  run?: Pick<Loaded, 'facts' | 'chats'>,
): Effect.Effect<Resumable, T3Unreachable, RunsRepository | T3> {
  return Effect.map(earlier(runId, dispatch), (back) => {
    if (!back) return '';
    const now = run && back.thread === planChatOf(run.chats) ? { ...back, facts: run.facts } : back;
    return RESUMABLE[resumeTo({ ...now, approved: approvedIn(now.facts) })];
  });
}
