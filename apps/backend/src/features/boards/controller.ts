// Board routes (contracts' `docket`): made, edited, archived, restored, deleted, their members, invitations, grants,
// statuses, labels, projects, views and pipeline. What the boards and one board show is the issues feature's.
import { docket } from '@agentlab/core/docket';
import { serve } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Answer } from '@/core/answer.ts';
import { Runner } from '@/core/runner.ts';
import { BoardsEditService } from './edit.service.ts';
import type { PersonWho } from './utils/types.ts';

const REFUSED = { BoardNotFound: 404, BoardForbidden: 403, BoardRefused: 400 } as const;

export class BoardsController extends Context.Service<
  BoardsController,
  { readonly routes: (app: FastifyInstance, viewer: (req: FastifyRequest) => PersonWho) => void }
>()('agentlab/boards/BoardsController') {
  static readonly make = Effect.gen(function* make() {
    const edit = yield* BoardsEditService;
    const answer = yield* Answer;
    const run = yield* Runner;
    return {
      routes: (app, viewer) => {
        serve(app, docket.createBoard, (i, req) => {
          const who = viewer(req);
          const work = Effect.map(edit.createBoard(who, i.kind, i.key, i.name), (board) => ({
            message: `Made ${board.key}.`,
            issue: null,
          }));
          return run.promise(answer.answeredWith('docket.boards.create', work, REFUSED));
        });
        serve(app, docket.editBoard, (i, req) => {
          const who = viewer(req);
          const work = Effect.map(edit.editBoard(who, i.board, i), () => ({ message: 'Saved.', issue: null }));
          return run.promise(answer.answeredWith('docket.boards.edit', work, REFUSED));
        });
        serve(app, docket.archiveBoard, (i, req) => {
          const who = viewer(req);
          const work = Effect.map(edit.archiveBoard(who, i.board), () => ({ message: 'Board archived.', issue: null }));
          return run.promise(answer.answeredWith('docket.boards.archive', work, REFUSED));
        });
        serve(app, docket.restoreBoard, (i, req) => {
          const who = viewer(req);
          const work = Effect.map(edit.restoreBoard(who, i.board), (board) => ({
            message: `${board.name} is back.`,
            issue: null,
          }));
          return run.promise(answer.answeredWith('docket.boards.restore', work, REFUSED));
        });
        serve(app, docket.deleteBoard, (i, req) => {
          const who = viewer(req);
          const work = Effect.map(edit.deleteBoard(who, i.board, i.confirm), (board) => ({
            message: `Deleted ${board.name}.`,
            issue: null,
          }));
          return run.promise(answer.answeredWith('docket.boards.delete', work, REFUSED));
        });
        serve(app, docket.setMember, (i, req) => {
          const who = viewer(req);
          const work = Effect.map(edit.setMember(who, i.board, i.email, i.role), () => ({
            message: 'Saved.',
            issue: null,
          }));
          return run.promise(answer.answeredWith('docket.boards.set-member', work, REFUSED));
        });
        serve(app, docket.removeMember, (i, req) => {
          const who = viewer(req);
          const work = Effect.map(edit.removeMember(who, i.board, i.email), () => ({
            message: 'Removed.',
            issue: null,
          }));
          return run.promise(answer.answeredWith('docket.boards.remove-member', work, REFUSED));
        });
        serve(app, docket.answerInvite, (i, req) => {
          const who = viewer(req);
          const work = Effect.map(edit.answerInvite(who, i.board, i.email, i.accept, i.role), (message) => ({
            message,
            issue: null,
          }));
          return run.promise(answer.answeredWith('docket.boards.answer-invite', work, REFUSED));
        });
        serve(app, docket.setGrant, (i, req) => {
          const who = viewer(req);
          const work = Effect.map(edit.setGrant(who, i.board, i.agent, i.level), (message) => ({
            message,
            issue: null,
          }));
          return run.promise(answer.answeredWith('docket.boards.set-grant', work, REFUSED));
        });
        serve(app, docket.setStatuses, (i, req) => {
          const who = viewer(req);
          const work = Effect.map(edit.setStatuses(who, i.board, i.statuses), () => ({
            message: 'Statuses saved.',
            issue: null,
          }));
          return run.promise(answer.answeredWith('docket.boards.set-statuses', work, REFUSED));
        });
        serve(app, docket.setLabels, (i, req) => {
          const who = viewer(req);
          const work = Effect.map(edit.setLabels(who, i.board, i.labels), () => ({
            message: 'Labels saved.',
            issue: null,
          }));
          return run.promise(answer.answeredWith('docket.boards.set-labels', work, REFUSED));
        });
        serve(app, docket.setProjects, (i, req) => {
          const who = viewer(req);
          const work = Effect.map(edit.setProjects(who, i.board, i.projects), () => ({
            message: 'Projects saved.',
            issue: null,
          }));
          return run.promise(answer.answeredWith('docket.boards.set-projects', work, REFUSED));
        });
        serve(app, docket.saveView, (i, req) => {
          const who = viewer(req);
          const work = Effect.map(edit.saveView(who, i.board, i.view), (name) => ({
            message: `Saved the view ${name}.`,
            issue: null,
          }));
          return run.promise(answer.answeredWith('docket.boards.save-view', work, REFUSED));
        });
        serve(app, docket.deleteView, (i, req) => {
          const who = viewer(req);
          const work = Effect.map(edit.deleteView(who, i.board, i.view), () => ({
            message: 'View removed.',
            issue: null,
          }));
          return run.promise(answer.answeredWith('docket.boards.delete-view', work, REFUSED));
        });
        serve(app, docket.setPipeline, (i, req) => {
          const who = viewer(req);
          const work = Effect.map(edit.setPipeline(who, i.board, i.pipeline), () => ({
            message: 'Saved.',
            issue: null,
          }));
          return run.promise(answer.answeredWith('docket.boards.set-pipeline', work, REFUSED));
        });
      },
    } satisfies BoardsController['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(BoardsEditService.layer, Answer.layer)),
  );
}
