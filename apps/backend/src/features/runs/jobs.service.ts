// The jobs API every stack serves, scoped: a person sees the jobs about issues they can read, calls to their own agents
// and notices to them; they retry and dismiss only what is theirs to (below).
import { record } from '@agentlab/platform/changes';
import type { JobView } from '@agentlab/core/jobs';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { DocketJobs, type JobInfo } from '@/core/docket-jobs.ts';
import { DispatchData } from '@/core/utils/docket-jobs.ts';
import {
  BoardsAccessService,
  type BoardForbidden,
  type BoardNotFound,
  type PersonWho,
} from '@/features/boards/index.ts';
import { IssuesService, type IssueNotFound, type IssueRow } from '@/features/issues/index.ts';
import { RunsCallService } from './call.service.ts';
import { JobConflict, JobForbidden, JobNotFound, type RunConflict } from './errors.ts';
import { RunsMentionsService } from './mentions.service.ts';
import { RunsViewService } from './view.service.ts';

export type JobFailure = JobNotFound | JobForbidden | JobConflict | RunConflict | BoardNotFound | BoardForbidden;

export class RunsJobsService extends Context.Service<
  RunsJobsService,
  {
    // the jobs the person sees, of this queue when one is named
    readonly list: (
      who: PersonWho,
      state: JobView['state'] | undefined,
      queue: string | undefined,
    ) => Effect.Effect<JobView[], BoardNotFound>;
    // a failed job of this issue sent again (its issue, as it is now)
    readonly retryOnIssue: (
      who: PersonWho,
      issue: IssueRow,
      job: string,
    ) => Effect.Effect<IssueRow, JobFailure | IssueNotFound>;
    readonly retry: (who: PersonWho, id: string) => Effect.Effect<void, JobFailure>;
    readonly dismiss: (who: PersonWho, id: string) => Effect.Effect<void, JobFailure>;
  }
>()('agentlab/runs/RunsJobsService') {
  static readonly make = Effect.gen(function* make() {
    const db = yield* Database;
    const jobs = yield* DocketJobs;
    const access = yield* BoardsAccessService;
    const issues = yield* IssuesService;
    const calls = yield* RunsCallService;
    const mentions = yield* RunsMentionsService;

    const readable = (who: PersonWho, job: JobInfo) =>
      Effect.gen(function* readable() {
        if (job.person === who.email || (yield* access.agentsOf(who.email)).includes(job.agent)) return true;
        const issue = job.issue ? yield* issues.find(job.issue) : undefined;
        return issue !== undefined && (yield* access.canRead(who, issue));
      });
    // a failed job is on its issue and counted for its agent's owner, and no row says it went: the feed is told
    const jobChanged = (job: JobInfo) =>
      Effect.sync(() => {
        if (job.issue) record(db.$client, 'issue', job.issue);
        if (job.agent) record(db.$client, 'jobs', job.agent);
      });
    // a call to an agent tried again goes back as it was: a mention's is the mentions', every other a run's
    const tryAgain = (data: DispatchData) =>
      data.call === 'runMention' ? mentions.retrying(data) : calls.retrying(data);
    // who sends a failed job again: a call to an agent only its owner (it may carry their decision, such as a merge's
    // yes), a notice only whom it is for, a Linear change whoever may change the issue
    const retryFor = (who: PersonWho, job: JobInfo) =>
      Effect.gen(function* retryFor() {
        if (job.agent) {
          if (!(yield* access.agentsOf(who.email)).includes(job.agent)) {
            return yield* new JobForbidden({ message: `Only ${job.agent}’s owner sends its calls again.` });
          }
        } else if (job.person) {
          if (job.person !== who.email)
            return yield* new JobForbidden({ message: 'Only whom it is for sends it again.' });
        } else {
          const issue = job.issue ? yield* issues.find(job.issue) : undefined;
          if (!issue) return yield* new JobNotFound({ message: `No job ${job.view.id}.` });
          yield* access.need(who, issue, 'work');
        }
        if (job.view.state !== 'failed')
          return yield* new JobConflict({ message: 'Only a failed job can be retried.' });
        const call = job.view.name === 'dispatch' ? DispatchData.safeParse(job.data) : undefined;
        if (call?.success) yield* tryAgain(call.data);
        if (!(yield* Effect.orDie(jobs.retry(job.view.id)))) {
          return yield* new JobConflict({ message: 'Only a failed job can be retried.' });
        }
        yield* jobChanged(job);
      });
    const seen = (who: PersonWho, id: string) =>
      Effect.gen(function* seen() {
        const job = yield* Effect.orDie(jobs.find(id));
        if (!job || !(yield* readable(who, job))) return yield* new JobNotFound({ message: `No job ${id}.` });
        return job;
      });

    return {
      list: (who, state, queue) =>
        Effect.gen(function* list() {
          const out: JobView[] = [];
          for (const j of yield* Effect.orDie(jobs.list(state))) {
            if ((yield* readable(who, j)) && (!queue || j.view.queue === queue)) out.push(j.view);
          }
          return out;
        }),
      retryOnIssue: (who, issue, id) =>
        Effect.gen(function* retryOnIssue() {
          const job = yield* Effect.orDie(jobs.find(id));
          if (job?.issue !== issue.id || job.view.state !== 'failed') {
            return yield* new JobNotFound({ message: 'No failed job by that id on this issue.' });
          }
          yield* retryFor(who, job);
          return yield* issues.get(issue.id);
        }),
      retry: (who, id) =>
        Effect.gen(function* retry() {
          yield* retryFor(who, yield* seen(who, id));
        }),
      dismiss: (who, id) =>
        Effect.gen(function* dismiss() {
          const job = yield* seen(who, id);
          if (job.person !== who.email && !(yield* access.agentsOf(who.email)).includes(job.agent)) {
            return yield* new JobForbidden({ message: 'Only whom it is for dismisses it.' });
          }
          if (!(yield* Effect.orDie(jobs.dismiss(id)))) {
            return yield* new JobConflict({ message: 'Only a failed job can be dismissed.' });
          }
          yield* jobChanged(job);
        }),
    } satisfies RunsJobsService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(RunsCallService.layer, RunsViewService.layer)),
  );
}
