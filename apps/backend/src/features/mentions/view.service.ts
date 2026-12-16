// A companion asked by @mention on an issue, as Docket knows it: the ask that starts it and the runs an issue shows. The
// agent's reports of how it went are report.service.ts; the agent's side of it is service.ts.
import { Context, Effect, Layer } from 'effect';
import { newId } from '@/core/utils/ids.ts';
import { DocketBase } from '@/core/docket-base.ts';
import { DocketJobs } from '@/core/docket-jobs.ts';
import type { BoardRow } from '@/features/boards/index.ts';
import type { CommentRow } from '@/features/comments/index.ts';
import { IssuesService, type IssueRow } from '@/features/issues/index.ts';
import type { MentionCall, MentionSummary, MentionViewRow } from './utils/types.ts';
import { queuedRun, summaryOf } from './utils/view.ts';
import { MentionsViewRepository } from './view.repository.ts';

export class MentionsViewService extends Context.Service<
  MentionsViewService,
  {
    // the person's @mention: a run queued, its agent dispatched
    readonly ask: (a: {
      issue: IssueRow;
      board: BoardRow;
      comment: CommentRow;
      root: string;
      agent: string;
      companion: string;
      by: string;
    }) => Effect.Effect<MentionViewRow>;
    readonly mentionsOf: (issue: string) => Effect.Effect<MentionSummary[]>;
    // the hub tried a failed mention again: it goes back in line
    readonly retrying: (d: MentionCall) => Effect.Effect<void>;
    // the last run a person asked in a thread
    readonly lastAsked: (issue: string, root: string, by: string) => Effect.Effect<MentionViewRow | undefined>;
    // every run on the board's issues, gone with the board
    readonly dropOfBoard: (board: string) => Effect.Effect<void>;
  }
>()('agentlab/mentions/MentionsViewService') {
  static readonly make = Effect.gen(function* make() {
    const { now } = yield* DocketBase;
    const jobs = yield* DocketJobs;
    const repo = yield* MentionsViewRepository;
    const issues = yield* IssuesService;
    return {
      ask: (a) =>
        Effect.gen(function* ask() {
          const row = queuedRun(
            {
              id: newId(),
              issue: a.issue.id,
              comment: a.comment.id,
              root: a.root,
              agent: a.agent,
              companion: a.companion,
              by: a.by,
            },
            now(),
          );
          yield* repo.insert(row);
          yield* issues.log(a.issue.id, 'asked_companion', `person:${a.by}`, '', '', a.companion || a.agent);
          const brief = yield* issues.brief(a.issue, a.board);
          const byName = yield* issues.actorName({ kind: 'person', email: a.by });
          yield* Effect.orDie(
            jobs.dispatch({
              call: 'runMention',
              agent: a.agent,
              issue: a.issue.id,
              input: {
                mentionId: row.id,
                ...(a.companion ? { companion: a.companion } : {}),
                root: a.root,
                issue: brief,
                comment: { id: a.comment.id, body: a.comment.body, by: { kind: 'person', email: a.by }, byName },
              },
            }),
          );
          return row;
        }),
      mentionsOf: (issue) => Effect.map(repo.ofIssue(issue), (rows) => rows.map(summaryOf)),
      retrying: (d) =>
        Effect.gen(function* retrying() {
          const row = yield* repo.get(d.input.mentionId);
          if (row?.state === 'failed') yield* repo.save(row.id, { state: 'queued', seq: 0, reason: '', ended: 0 });
        }),
      lastAsked: repo.lastAsked,
      dropOfBoard: (board) =>
        Effect.gen(function* dropOfBoard() {
          const ids = yield* issues.ofBoard(board);
          if (ids.length > 0) yield* repo.dropOfIssues(ids);
        }),
    } satisfies MentionsViewService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(MentionsViewRepository.layer));
}
