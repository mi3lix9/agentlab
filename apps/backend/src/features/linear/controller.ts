// Linear's routes (contracts' `docket`): a board's key, settings, statuses, re-sync and the import of a team.
import { docket } from '@agentlab/core/docket';
import { serve } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Answer } from '@/core/answer.ts';
import { Runner } from '@/core/runner.ts';
import type { PersonWho } from '@/features/boards/index.ts';
import { LinearService } from './service.ts';

const REFUSED = {
  LinearUnreachable: 502,
  LinearRefused: 400,
  LinearNotFound: 404,
  BoardNotFound: 404,
  BoardForbidden: 403,
  BoardRefused: 400,
} as const;

export class LinearController extends Context.Service<
  LinearController,
  { readonly routes: (app: FastifyInstance, viewer: (req: FastifyRequest) => PersonWho) => void }
>()('agentlab/linear/LinearController') {
  static readonly make = Effect.gen(function* make() {
    const sync = yield* LinearService;
    const answer = yield* Answer;
    const run = yield* Runner;
    return {
      routes: (app, viewer) => {
        serve(app, docket.linearKey, (i, req) => {
          const who = viewer(req);
          const work = Effect.map(sync.setKey(who, i.board, i.key), (message) => ({ message, issue: null }));
          return run.promise(answer.answeredWith('docket.linear.key', work, REFUSED));
        });
        serve(app, docket.linearSettings, (i, req) => {
          const who = viewer(req);
          const work = Effect.map(sync.setSettings(who, i.board, i), (message) => ({ message, issue: null }));
          return run.promise(answer.answeredWith('docket.linear.settings', work, REFUSED));
        });
        serve(app, docket.linearStates, (i, req) => {
          const who = viewer(req);
          const work = Effect.map(sync.followWorkflow(who, i.board), (message) => ({ message, issue: null }));
          return run.promise(answer.answeredWith('docket.linear.states', work, REFUSED));
        });
        serve(app, docket.linearResync, (i, req) => {
          const who = viewer(req);
          const work = Effect.map(sync.resync(who, i.board), () => ({
            message: 'Re-syncing every issue with Linear.',
            issue: null,
          }));
          return run.promise(answer.answeredWith('docket.linear.resync', work, REFUSED));
        });
        serve(app, docket.linearTeams, (i, req) => {
          viewer(req);
          const work = Effect.map(sync.teamsFor(i.key), (teams) => ({
            teams: teams.map((t) => ({ id: t.id, key: t.key, name: t.name, issues: t.issues ?? 0 })),
          }));
          return run.promise(answer.answeredWith('docket.linear.teams', work, REFUSED));
        });
        serve(app, docket.linearImport, (i, req) => {
          const who = viewer(req);
          const work = Effect.map(sync.importBoard(who, i), ({ board, job }) => ({
            message: `Made ${board.key}; its issues are on their way from Linear.`,
            board: board.key,
            job,
          }));
          return run.promise(answer.answeredWith('docket.linear.import', work, REFUSED));
        });
        serve(app, docket.linearImportJob, (i, req) => {
          const who = viewer(req);
          const work = Effect.map(sync.importJob(who, i.job), (job) => ({ job }));
          return run.promise(answer.answeredWith('docket.linear.import-job', work, REFUSED));
        });
      },
    } satisfies LinearController['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(LinearService.layer, Answer.layer)),
  );
}
