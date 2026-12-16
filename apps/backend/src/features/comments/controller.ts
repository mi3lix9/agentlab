// Comment routes (contracts' `docket`): written, edited, deleted, reacted to, resolved and shared with Linear.
import { docket } from '@agentlab/core/docket';
import { serve } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Answer } from '@/core/answer.ts';
import { Runner } from '@/core/runner.ts';
import type { PersonWho } from '@/features/boards/index.ts';
import { IssuesReadService, IssuesService } from '@/features/issues/index.ts';
import { CommentsEditService } from './edit.service.ts';

const REFUSED = {
  CommentNotFound: 404,
  CommentForbidden: 403,
  CommentRefused: 400,
  IssueNotFound: 404,
  IssueForbidden: 403,
  IssueRefused: 400,
  BoardNotFound: 404,
  BoardForbidden: 403,
} as const;

export class CommentsController extends Context.Service<
  CommentsController,
  { readonly routes: (app: FastifyInstance, viewer: (req: FastifyRequest) => PersonWho) => void }
>()('agentlab/comments/CommentsController') {
  static readonly make = Effect.gen(function* make() {
    const edit = yield* CommentsEditService;
    const issues = yield* IssuesService;
    const read = yield* IssuesReadService;
    const answer = yield* Answer;
    const run = yield* Runner;
    return {
      routes: (app, viewer) => {
        serve(app, docket.comment, (i, req) => {
          const who = viewer(req);
          const work = Effect.gen(function* comment() {
            const out = yield* edit.comment(who, i.issue, i.body, i.parent ?? '', i.id);
            const issue = yield* issues.get(out.comment.issue);
            const message = out.asked.length ? `Asked ${out.asked.join(', ')}.` : 'Commented.';
            return yield* read.acted(who, message, issue);
          });
          return run.promise(answer.answeredWith('docket.comments.comment', work, REFUSED));
        });
        serve(app, docket.editComment, (i, req) => {
          const who = viewer(req);
          const work = Effect.flatMap(edit.editComment(who, i.comment, i.body), (issue) =>
            read.acted(who, 'Saved.', issue),
          );
          return run.promise(answer.answeredWith('docket.comments.edit', work, REFUSED));
        });
        serve(app, docket.deleteComment, (i, req) => {
          const who = viewer(req);
          const work = Effect.flatMap(edit.deleteComment(who, i.comment), (issue) =>
            read.acted(who, 'Comment deleted.', issue),
          );
          return run.promise(answer.answeredWith('docket.comments.delete', work, REFUSED));
        });
        serve(app, docket.react, (i, req) => {
          const who = viewer(req);
          const work = Effect.gen(function* react() {
            const row = yield* edit.react(who, i.comment, i.emoji);
            const issue = yield* issues.get(row.issue);
            return yield* read.acted(who, '', issue);
          });
          return run.promise(answer.answeredWith('docket.comments.react', work, REFUSED));
        });
        serve(app, docket.resolveThread, (i, req) => {
          const who = viewer(req);
          const work = Effect.flatMap(edit.resolveThread(who, i.comment, i.resolved), ({ issue }) =>
            read.acted(who, i.resolved ? 'Resolved.' : 'Opened again.', issue),
          );
          return run.promise(answer.answeredWith('docket.comments.resolve', work, REFUSED));
        });
        serve(app, docket.shareComment, (i, req) => {
          const who = viewer(req);
          const work = Effect.flatMap(edit.shareComment(who, i.comment), (issue) =>
            read.acted(who, 'It goes to Linear, naming who wrote it.', issue),
          );
          return run.promise(answer.answeredWith('docket.comments.share', work, REFUSED));
        });
      },
    } satisfies CommentsController['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(CommentsEditService.layer, Answer.layer)),
  );
}
