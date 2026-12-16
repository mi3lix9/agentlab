// The jobs routes (contracts' `docket` and `jobs`): the failed jobs a person sees, and retrying or dismissing what is
// theirs to.
import { docket } from '@agentlab/core/docket';
import { jobs } from '@agentlab/core/jobs';
import { serve } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Answer } from '@/core/answer.ts';
import { Runner } from '@/core/runner.ts';
import type { PersonWho } from '@/features/boards/index.ts';
import { IssuesReadService, IssuesService } from '@/features/issues/index.ts';
import { RunsJobsService } from './jobs.service.ts';

const REFUSED = {
  JobNotFound: 404,
  JobForbidden: 403,
  JobConflict: 409,
  RunConflict: 409,
  IssueNotFound: 404,
  BoardNotFound: 404,
  BoardForbidden: 403,
} as const;

export class RunsJobsController extends Context.Service<
  RunsJobsController,
  { readonly routes: (app: FastifyInstance, viewer: (req: FastifyRequest) => PersonWho) => void }
>()('agentlab/runs/RunsJobsController') {
  static readonly make = Effect.gen(function* make() {
    const issues = yield* IssuesService;
    const reads = yield* IssuesReadService;
    const service = yield* RunsJobsService;
    const answer = yield* Answer;
    const run = yield* Runner;
    return {
      routes: (app, viewer) => {
        serve(app, docket.retryJob, (i, req) => {
          const who = viewer(req);
          const work = Effect.gen(function* retryJob() {
            const { issue } = yield* issues.issueFor(who, i.issue, 'read');
            const again = yield* service.retryOnIssue(who, issue, i.job);
            return yield* reads.acted(who, 'Trying it again.', again);
          });
          return run.promise(answer.answeredWith('docket.jobs.retry-on-issue', work, REFUSED));
        });
        serve(app, jobs.list, (i, req) => {
          const who = viewer(req);
          const work = Effect.map(service.list(who, i.state, i.queue), (list) => ({ jobs: list }));
          return run.promise(answer.answeredWith('jobs.list', work, REFUSED));
        });
        serve(app, jobs.retry, (i, req) => {
          const who = viewer(req);
          return run.promise(
            answer.answeredWith('jobs.retry', Effect.as(service.retry(who, i.id), { ok: true as const }), REFUSED),
          );
        });
        serve(app, jobs.dismiss, (i, req) => {
          const who = viewer(req);
          return run.promise(
            answer.answeredWith('jobs.dismiss', Effect.as(service.dismiss(who, i.id), { ok: true as const }), REFUSED),
          );
        });
      },
    } satisfies RunsJobsController['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(RunsJobsService.layer, Answer.layer)),
  );
}
