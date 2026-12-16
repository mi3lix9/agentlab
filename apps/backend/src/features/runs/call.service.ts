// A call to an agent that gave up (every try failed, or the agent refused it for good): what it meant shows on its run,
// so nothing waits on it unseen; a retry from the hub puts it back as it was before.
import { Context, Effect, Layer } from 'effect';
import { isRunning } from '@/core/utils/docket-runs.ts';
import { BoardsAccessService, BoardsService, type BoardNotFound } from '@/features/boards/index.ts';
import { IssuesService } from '@/features/issues/index.ts';
import { RunConflict } from './errors.ts';
import { RunsNoticesService } from './notices.service.ts';
import { RunsRequestsService } from './requests.service.ts';
import type { RunCall } from './utils/unreached.ts';
import { RunsViewService } from './view.service.ts';

export class RunsCallService extends Context.Service<
  RunsCallService,
  {
    // the last try failed: nothing is written to the run, its request is refused, and the card shows it (a queued run
    // waits for its agent, a stop is stuck, an answer is asked again)
    readonly unreached: (d: RunCall, reason: string) => Effect.Effect<void, BoardNotFound>;
    // a failed call is tried again from the hub: its request goes back in line, and the card stops showing it refused
    readonly retrying: (d: RunCall) => Effect.Effect<void, RunConflict>;
  }
>()('agentlab/runs/RunsCallService') {
  static readonly make = Effect.gen(function* make() {
    const views = yield* RunsViewService;
    const boards = yield* BoardsService;
    const access = yield* BoardsAccessService;
    const issues = yield* IssuesService;
    const requests = yield* RunsRequestsService;
    const notices = yield* RunsNoticesService;
    return {
      unreached: (d, reason) =>
        Effect.gen(function* unreached() {
          const issue = yield* issues.byId(d.issue);
          const why = reason.slice(0, 300);
          switch (d.call) {
            case 'startRun': {
              if (yield* requests.refused(d, why)) {
                yield* issues.log(d.issue, 'unreached', 'pipeline', '', '', `Couldn’t start: ${why}`);
              }
              return;
            }
            case 'decide': {
              if (!(yield* requests.refused(d, why))) return;
              const run = views.run(d.input.runId);
              yield* issues.log(
                d.issue,
                'unreached',
                'pipeline',
                '',
                '',
                `Your answer didn’t get through (${why}): answer again.`,
              );
              const owner = yield* access.ownerOf(d.agent);
              if (issue && owner && isRunning(run) && run.ask) {
                const board = yield* boards.get(issue.board);
                yield* notices.addNotice({ person: owner, board, issue, kind: 'ask', by: 'pipeline' });
              }
              return;
            }
            case 'stopRun': {
              // its chats were never asked to stop: they show stuck, as still running
              const stuck = `the stop did not reach ${d.agent}: ${why}`;
              if (yield* requests.refused(d, stuck))
                yield* issues.log(d.issue, 'halt', 'pipeline', 'requesting', 'stuck', stuck);
              return;
            }
            case 'steer':
              yield* requests.refused(d, why);
              yield* issues.log(d.issue, 'unreached', 'pipeline', '', '', `Your comment didn’t get through (${why}).`);
              return;
          }
        }),
      retrying: (d) =>
        Effect.gen(function* retrying() {
          if (d.call === 'startRun') {
            const latest = views.idsOf(d.issue, 1)[0];
            if (latest !== d.input.runId && views.request(d.request ?? '')?.state === 'refused') {
              return yield* new RunConflict({ message: 'The issue moved on since: start it again instead.' });
            }
          }
          yield* requests.retried(d);
        }),
    } satisfies RunsCallService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(RunsViewService.layer, RunsRequestsService.layer)),
  );
}
