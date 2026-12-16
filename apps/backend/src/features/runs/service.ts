// What this agent does for a Docket run: the owner's actions the Docket service sends (start, stop, an answer, a
// comment), the reconciler's look at a run, and the drain of what its moves owe. Each is one wide event, and what
// reaches T3, GitHub and the Docket link goes through the services of layer.ts.
import { Context, Effect, Layer } from 'effect';
import type { DocketError, NotWaiting, T3Unreachable } from './errors.ts';
import { unit, type Services } from './utils/services.ts';
import { RunsRepository } from './repository.ts';
import { drain, pendingRuns } from './utils/effects.ts';
import { cardOf } from './utils/moves.ts';
import { decide, fail, reportResumables, startRun, steer, stopRun } from './utils/owner-events.ts';
import type { Lane } from './utils/owed.ts';
import type { Decision, Dispatch } from './utils/pipeline.ts';
import { tick } from './utils/reconcile.ts';

export class RunsService extends Context.Service<
  RunsService,
  {
    // a run to start, or start again after it was stopped or failed
    readonly start: (dispatch: Dispatch) => Effect.Effect<void>;
    readonly decide: (decision: Decision) => Effect.Effect<void, NotWaiting>;
    readonly stop: (runId: string, by: string) => Effect.Effect<void>;
    // the owner's comment reaches the run's work chat; whether it took it
    readonly steer: (runId: string, text: string) => Effect.Effect<boolean>;
    readonly fail: (runId: string, why: string) => Effect.Effect<void>;
    // one look at the run; when to look again (ms from now)
    readonly tick: (runId: string) => Effect.Effect<number | undefined>;
    // its effects in a lane that are due, in order; when the next is due (epoch ms)
    readonly drain: (runId: string, lane: Lane) => Effect.Effect<number | undefined>;
    // the newest over run of each issue tells Docket what it can be resumed to
    readonly reportResumables: Effect.Effect<void, T3Unreachable>;
    // the runs and lanes with effects pending (a restart left them)
    readonly pending: Effect.Effect<{ runId: string; lane: Lane }[]>;
    // the runs that are not over (a restart left them without their jobs)
    readonly going: Effect.Effect<string[]>;
    // the run's issue, for people reading its jobs
    readonly card: (runId: string) => Effect.Effect<{ card: string; cardUrl: string }>;
  }
>()('agentlab/runs/RunsService', {
  make: Effect.gen(function* make() {
    const services = yield* Effect.context<Services>();
    const repo = yield* RunsRepository;
    const given = <A, E extends DocketError>(
      action: string,
      fields: Parameters<typeof unit>[1],
      program: Effect.Effect<A, E, Services>,
    ) => Effect.provideContext(unit(action, fields, program), services);
    const of = (runId: string) => ({ run: { id: runId } });
    return {
      start: (dispatch) => given('start', of(dispatch.runId), startRun(dispatch)),
      decide: (decision) => given('decide', of(decision.runId), decide(decision)),
      stop: (runId, by) => given('stop', of(runId), stopRun(runId, by)),
      steer: (runId, text) => given('steer', of(runId), steer(runId, text)),
      fail: (runId, why) => given('fail', of(runId), fail(runId, why)),
      tick: (runId) => given('tick', of(runId), tick(runId)),
      drain: (runId, lane) => given('effects', { ...of(runId), effect: { lane } }, drain(runId, lane)),
      reportResumables: given('resumables', {}, reportResumables()),
      pending: Effect.provideContext(pendingRuns(), services),
      going: repo.going(),
      card: (runId) => Effect.map(repo.row(runId), cardOf),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
