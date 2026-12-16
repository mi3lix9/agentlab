// What the boards show (contracts' `docket`): a person's boards, one board whole (cached by its version), a page of
// its closed issues and the agents' tools.
import { docket } from '@agentlab/core/docket';
import { serve } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Answer } from '@/core/answer.ts';
import { unchanged } from '@/core/http.ts';
import { Runner } from '@/core/runner.ts';
import type { PersonWho } from '@/features/boards/index.ts';
import { IssuesBoardReadService, type ToolEntry } from './board-read.service.ts';

const REFUSED = { BoardNotFound: 404, BoardForbidden: 403 } as const;

export class IssuesBoardReadController extends Context.Service<
  IssuesBoardReadController,
  {
    // `catalogue`: the agents' tools (the Docket MCP server knows them)
    readonly routes: (
      app: FastifyInstance,
      viewer: (req: FastifyRequest) => PersonWho,
      catalogue: () => ToolEntry[],
    ) => void;
  }
>()('agentlab/issues/IssuesBoardReadController') {
  static readonly make = Effect.gen(function* make() {
    const reads = yield* IssuesBoardReadService;
    const answer = yield* Answer;
    const run = yield* Runner;
    return {
      routes: (app, viewer, catalogue) => {
        serve(app, docket.tools, (_i, req) => {
          const who = viewer(req);
          return run.promise(answer.answeredWith('docket.boards.tools', reads.tools(who, catalogue()), REFUSED));
        });
        serve(app, docket.boards, (_i, req) => {
          const who = viewer(req);
          return run.promise(answer.answeredWith('docket.boards.list', reads.boards(who), REFUSED));
        });
        serve(app, docket.board, (i, req, reply) => {
          const who = viewer(req);
          const work = Effect.map(reads.board(who, i.board), (view) => {
            void reply.header('etag', `W/"${view.version}"`);
            if (unchanged(req.headers['if-none-match'], view.version)) return reply.code(304).send() as never;
            return view;
          });
          return run.promise(answer.answeredWith('docket.boards.read', work, REFUSED));
        });
        serve(app, docket.closed, (i, req) => {
          const who = viewer(req);
          return run.promise(
            answer.answeredWith('docket.boards.closed', reads.closed(who, i.board, i.before), REFUSED),
          );
        });
      },
    } satisfies IssuesBoardReadController['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(IssuesBoardReadService.layer, Answer.layer)),
  );
}
