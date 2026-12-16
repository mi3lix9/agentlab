// Run routes (contracts' `docket`): the agent owner's Start, Resume, Stop, answers and the merge's Undo.
import { docket } from '@agentlab/core/docket';
import { serve } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Answer } from '@/core/answer.ts';
import { Runner } from '@/core/runner.ts';
import {
  BoardsAccessService,
  type BoardForbidden,
  type BoardNotFound,
  type BoardRow,
  type PersonWho,
} from '@/features/boards/index.ts';
import { IssuesReadService, IssuesService, type IssueNotFound, type IssueRow } from '@/features/issues/index.ts';
import { RunsAskService } from './ask.service.ts';
import type { CardFailure, RunForbidden } from './errors.ts';

const REFUSED = {
  RunRefused: 400,
  RunForbidden: 403,
  RunConflict: 409,
  RunNotFound: 404,
  IssueNotFound: 404,
  IssueForbidden: 403,
  IssueRefused: 400,
  BoardNotFound: 404,
  BoardForbidden: 403,
  StatusMissing: 500,
} as const;

type Failure = CardFailure | RunForbidden | IssueNotFound | BoardNotFound | BoardForbidden;

interface Input {
  yes?: boolean;
  text?: string;
}

export class RunsController extends Context.Service<
  RunsController,
  { readonly routes: (app: FastifyInstance, viewer: (req: FastifyRequest) => PersonWho) => void }
>()('agentlab/runs/RunsController') {
  static readonly make = Effect.gen(function* make() {
    const access = yield* BoardsAccessService;
    const issues = yield* IssuesService;
    const reads = yield* IssuesReadService;
    const ask = yield* RunsAskService;
    const answer = yield* Answer;
    const runner = yield* Runner;
    // an owner's action on the issue as the viewer, answered with its message and the issue's card
    const acting =
      (viewer: (req: FastifyRequest) => PersonWho, action: string) =>
      (fn: (who: PersonWho, issue: IssueRow, input: Input) => Effect.Effect<string, Failure>) =>
      (i: { issue: string } & Input, req: FastifyRequest) => {
        const who = viewer(req);
        const work = Effect.gen(function* run() {
          const { issue } = yield* issues.issueFor(who, i.issue, 'read');
          const message = yield* fn(who, issue, i);
          return yield* reads.acted(who, message, issue);
        });
        return runner.promise(answer.answeredWith(action, work, REFUSED));
      };
    const withBoard = (
      issue: IssueRow,
      who: PersonWho,
      needed: 'read' | 'work',
      use: (board: BoardRow) => Effect.Effect<string, Failure>,
    ) => Effect.flatMap(access.need(who, issue, needed), use);
    return {
      routes: (app, viewer) => {
        const run = (action: string) => acting(viewer, action);
        serve(
          app,
          docket.start,
          run('docket.runs.start')((who, issue) =>
            withBoard(issue, who, 'work', (board) => ask.start(who, issue, board)),
          ),
        );
        serve(
          app,
          docket.stop,
          run('docket.runs.stop')((who, issue) => ask.stop(who, issue)),
        );
        serve(
          app,
          docket.resume,
          run('docket.runs.resume')((who, issue) =>
            withBoard(issue, who, 'work', (board) => ask.resume(who, issue, board)),
          ),
        );
        serve(
          app,
          docket.dismissResume,
          run('docket.runs.dismiss-resume')((who, issue) => ask.dismissResume(who, issue)),
        );
        serve(
          app,
          docket.decide,
          run('docket.runs.decide')((who, issue, i) =>
            withBoard(issue, who, 'read', (board) => ask.decide(who, issue, board, i.yes === true, i.text ?? '')),
          ),
        );
        serve(
          app,
          docket.undo,
          run('docket.runs.undo')((who, issue) => ask.undo(who, issue)),
        );
      },
    } satisfies RunsController['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(RunsAskService.layer, Answer.layer)),
  );
}
