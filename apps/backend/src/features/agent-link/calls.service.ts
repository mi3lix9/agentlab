// The calls to an agent: one over its live link, what a call that gave up shows, and what trying it again does: a
// mention's is the mentions feature's, every other call is a run's.
import { CallError } from '@agentlab/core';
import { Context, Effect, Layer } from 'effect';
import type { DispatchData } from '@/core/utils/docket-jobs.ts';
import type { BoardNotFound } from '@/features/boards/index.ts';
import { IssuesService } from '@/features/issues/index.ts';
import { MentionsReportService, MentionsViewService, type MentionNotFound } from '@/features/mentions/index.ts';
import { RunsCallService, type RunConflict } from '@/features/runs/index.ts';
import { AgentLinkService } from './service.ts';

export class AgentLinkCallsService extends Context.Service<
  AgentLinkCallsService,
  {
    // one call to an agent over its live link (none: unreachable, and the job tries again); it fails with what the
    // agent's call threw, a CallError when the agent refused
    readonly send: (d: DispatchData) => Effect.Effect<void, unknown>;
    readonly unreached: (d: DispatchData, why: string) => Effect.Effect<void, BoardNotFound | MentionNotFound>;
    readonly retrying: (d: DispatchData) => Effect.Effect<void, RunConflict>;
  }
>()('agentlab/agent-link/AgentLinkCallsService') {
  static readonly make = Effect.gen(function* make() {
    const links = yield* AgentLinkService;
    const issues = yield* IssuesService;
    const mentions = yield* MentionsViewService;
    const mentionReports = yield* MentionsReportService;
    const runs = yield* RunsCallService;
    return {
      send: (d) =>
        Effect.gen(function* send() {
          const agent = yield* Effect.mapError(links.clientOf(d.agent), (error) => new CallError(0, error.message, ''));
          switch (d.call) {
            case 'steer': {
              const { taken } = yield* Effect.tryPromise({ try: () => agent.steer(d.input), catch: (e) => e });
              if (taken) yield* issues.log(d.issue, 'steered', d.input.by, '', '', d.input.text.slice(0, 200));
              return;
            }
            case 'runMention':
              return yield* Effect.tryPromise({ try: () => agent.runMention(d.input), catch: (e) => e });
            case 'startRun':
              return yield* Effect.tryPromise({ try: () => agent.startRun(d.input), catch: (e) => e });
            case 'decide':
              return yield* Effect.tryPromise({ try: () => agent.decide(d.input), catch: (e) => e });
            case 'stopRun':
              return yield* Effect.tryPromise({ try: () => agent.stopRun(d.input), catch: (e) => e });
          }
        }),
      unreached: (d, why) => (d.call === 'runMention' ? mentionReports.unreached(d, why) : runs.unreached(d, why)),
      retrying: (d) => (d.call === 'runMention' ? mentions.retrying(d) : runs.retrying(d)),
    } satisfies AgentLinkCallsService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make);
}
