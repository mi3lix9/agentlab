// What the service serves an agent over its link. The agent is whoever the service dialled: nothing in a payload can
// make it speak for another agent.
import { CallError } from '@agentlab/core';
import type { toDocket } from '@agentlab/core/docket-link';
import type { Handlers } from '@agentlab/platform/rpc/link';
import { Context, Effect, Layer } from 'effect';
import { Runner } from '@/core/runner.ts';
import { BoardsAccessService } from '@/features/boards/index.ts';
import { CompanionsViewService } from '@/features/companions/index.ts';
import { DocketMcpService } from '@/features/docket-mcp/index.ts';
import { IssuesEditService } from '@/features/issues/index.ts';
import { MentionsReportService } from '@/features/mentions/index.ts';
import { RunsReportService } from '@/features/runs/index.ts';
import { callErrorOf } from './utils/refusal.ts';

export class AgentLinkController extends Context.Service<
  AgentLinkController,
  { readonly handlers: (agent: string) => Handlers<typeof toDocket> }
>()('agentlab/agent-link/AgentLinkController', {
  make: Effect.gen(function* make() {
    const access = yield* BoardsAccessService;
    const companions = yield* CompanionsViewService;
    const edit = yield* IssuesEditService;
    const mcp = yield* DocketMcpService;
    const mentions = yield* MentionsReportService;
    const runs = yield* RunsReportService;
    const run = yield* Runner;
    // a refusal as the status the agent's call fails with, any other failure as it came
    const refusing = <A>(work: Effect.Effect<A, unknown>): Promise<A> =>
      run.promise(Effect.mapError(work, callErrorOf));
    return {
      handlers: (agent) => {
        const owner = Effect.flatMap(access.ownerOf(agent), (found) =>
          found
            ? Effect.succeed(found)
            : Effect.fail(new CallError(403, `${agent} is not an agent of this cluster`, '')),
        );
        return {
          mcp: (input) =>
            refusing(
              Effect.gen(function* mcpCall() {
                const who = {
                  kind: 'agent' as const,
                  agent,
                  owner: yield* owner,
                  ...(input.companion ? { companion: input.companion } : {}),
                };
                return { message: yield* mcp.handle(who, input.thread, input.message) };
              }),
            ),
          companions: (input) =>
            refusing(
              Effect.gen(function* companionsCall() {
                yield* owner;
                companions.setCompanions(agent, input.own, input.companions, input.repos);
                return { ok: true as const };
              }),
            ),
          report: (input) =>
            refusing(
              Effect.gen(function* reportCall() {
                yield* owner;
                yield* runs.report(agent, input);
                return { ok: true as const };
              }),
            ),
          issue: (input) =>
            refusing(
              Effect.gen(function* issueCall() {
                yield* owner;
                return { issue: yield* runs.issueFor(agent, input.id) };
              }),
            ),
          split: (input) =>
            refusing(
              Effect.gen(function* splitCall() {
                yield* owner;
                return yield* edit.split(agent, input);
              }),
            ),
          mention: (input) =>
            refusing(
              Effect.gen(function* mentionCall() {
                yield* owner;
                yield* mentions.report(agent, input);
                return { ok: true as const };
              }),
            ),
        };
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(RunsReportService.layer));
}
