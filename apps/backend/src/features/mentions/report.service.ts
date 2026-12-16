// The agent's reports of the mention runs it was dispatched: how each went, and a failed one told in the thread. Over the
// comments' changes, which ask the mentions' view service, so a report is a service of its own.
import { Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import { BoardsService } from '@/features/boards/index.ts';
import { CommentsEditService, CommentsService } from '@/features/comments/index.ts';
import { IssuesService } from '@/features/issues/index.ts';
import { MentionNotFound } from './errors.ts';
import { MentionsNoticesService } from './notices.service.ts';
import type { MentionCall, MentionReport } from './utils/types.ts';
import { actorOfRun, replyTo } from './utils/view.ts';
import { MentionsViewRepository } from './view.repository.ts';

export class MentionsReportService extends Context.Service<
  MentionsReportService,
  {
    // the agent's report of a mention run it was dispatched
    readonly report: (agent: string, input: MentionReport) => Effect.Effect<void, MentionNotFound>;
    // a mention's call gave up: the run failed, and its asker is told in the thread
    readonly unreached: (d: MentionCall, why: string) => Effect.Effect<void, MentionNotFound>;
  }
>()('agentlab/mentions/MentionsReportService') {
  static readonly make = Effect.gen(function* make() {
    const { now } = yield* DocketBase;
    const repo = yield* MentionsViewRepository;
    const issues = yield* IssuesService;
    const boards = yield* BoardsService;
    const comments = yield* CommentsService;
    const commentsEdit = yield* CommentsEditService;
    const notices = yield* MentionsNoticesService;
    const report = (agent: string, input: MentionReport) =>
      Effect.gen(function* report() {
        const run = yield* repo.get(input.mentionId);
        if (!run || run.agent !== agent) {
          return yield* new MentionNotFound({ message: `No mention run ${input.mentionId} of ${agent}.` });
        }
        if (run.state === 'answered' || run.state === 'failed') return; // a report sent again
        // the agent numbers its reports: one sent again, or one a newer report overtook, changes nothing
        if (input.seq !== undefined && input.seq <= run.seq) return;
        const seq = input.seq ?? run.seq;
        const issue = yield* issues.byId(run.issue);
        const board = issue ? yield* boards.byId(issue.board) : undefined;
        const actor = actorOfRun(agent, run.companion);
        if (input.state === 'started') {
          yield* repo.save(run.id, { state: 'started', seq, thread: input.thread ?? '' });
          return;
        }
        const ended = now();
        if (input.state === 'answered') {
          const reply = replyTo(run, yield* comments.ofIssue(run.issue));
          yield* repo.save(run.id, {
            state: 'answered',
            seq,
            ended,
            reply: reply ?? '',
            ...(input.thread ? { thread: input.thread } : {}),
          });
          if (issue && board) {
            yield* notices.replied({ person: run.by, board, issue, by: actor, comment: reply ?? '' });
          }
          return;
        }
        const why = (input.reason ?? 'the chat ended without an answer').slice(0, 300);
        yield* repo.save(run.id, { state: 'failed', seq, ended, reason: why });
        if (issue && board && !issue.archived) {
          // its text is never empty and it gives no id, so the comment is never refused
          const said = yield* Effect.orDie(
            commentsEdit.insertComment(issue, actor, `_I could not answer: ${why}._`, run.root),
          );
          yield* notices.replied({ person: run.by, board, issue, by: actor, comment: said.id });
        }
      });
    return {
      report,
      unreached: (d, why) => report(d.agent, { mentionId: d.input.mentionId, state: 'failed', reason: why }),
    } satisfies MentionsReportService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(MentionsViewRepository.layer));
}
