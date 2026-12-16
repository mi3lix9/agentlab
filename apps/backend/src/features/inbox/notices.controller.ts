// Docket's inbox routes (contracts' `docket`): a person's notices and Needs-you rows, read, marked and dismissed.
import { docket } from '@agentlab/core/docket';
import { serve } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Answer } from '@/core/answer.ts';
import { Runner } from '@/core/runner.ts';
import { BoardsAccessService, type PersonWho } from '@/features/boards/index.ts';
import { IssuesService } from '@/features/issues/index.ts';
import { RunsAskService } from '@/features/runs/index.ts';
import { NoticeNotFound } from './errors.ts';
import { InboxNoticesService } from './notices.service.ts';

const REFUSED = { NoticeNotFound: 404 } as const;

export class InboxNoticesController extends Context.Service<
  InboxNoticesController,
  {
    readonly routes: (app: FastifyInstance, viewer: (req: FastifyRequest) => PersonWho) => void;
  }
>()('agentlab/inbox/InboxNoticesController', {
  make: Effect.gen(function* make() {
    const access = yield* BoardsAccessService;
    const issues = yield* IssuesService;
    const notices = yield* InboxNoticesService;
    const runs = yield* RunsAskService;
    const answer = yield* Answer;
    const run = yield* Runner;
    return {
      routes: (app, viewer) => {
        serve(app, docket.inbox, (_i, req) =>
          run.promise(answer.answeredWith('docket.inbox.list', notices.docketInbox(viewer(req).email), REFUSED)),
        );
        serve(app, docket.needs, (_i, req) => {
          const email = viewer(req).email;
          const work = Effect.gen(function* needs() {
            const found = yield* notices.docketNeeds(email);
            return { ...found, resumes: yield* runs.resumesOf(yield* access.agentsOf(email)) };
          });
          return run.promise(answer.answeredWith('docket.inbox.needs', work, REFUSED));
        });
        serve(app, docket.readInbox, (i, req) => {
          const email = viewer(req).email;
          const work = Effect.gen(function* read() {
            const issue = i.issue ? yield* issues.find(i.issue) : undefined;
            // an issue named but gone (deleted, or a page open from before) reads nothing, never the whole inbox
            if (!i.issue || issue) yield* notices.readInbox(email, issue?.id);
            return { message: '', issue: null };
          });
          return run.promise(answer.answeredWith('docket.inbox.read', work, REFUSED));
        });
        serve(app, docket.markNotice, (i, req) => {
          const work = Effect.flatMap(notices.markNotice(viewer(req).email, i.notice, i.read), (marked) =>
            marked
              ? Effect.succeed({ message: i.read ? 'Marked read' : 'Marked unread', issue: null })
              : Effect.fail(new NoticeNotFound({ message: 'No such notice in your inbox.' })),
          );
          return run.promise(answer.answeredWith('docket.inbox.mark', work, REFUSED));
        });
        serve(app, docket.dismissNotice, (i, req) => {
          const work = Effect.flatMap(notices.dismissNotice(viewer(req).email, i.notice), (gone) =>
            gone
              ? Effect.succeed({ message: 'Dismissed', issue: null })
              : Effect.fail(new NoticeNotFound({ message: 'No such notice in your inbox.' })),
          );
          return run.promise(answer.answeredWith('docket.inbox.dismiss', work, REFUSED));
        });
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(InboxNoticesService.layer, RunsAskService.layer, Answer.layer)),
  );
}
