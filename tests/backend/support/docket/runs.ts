// The runs' rules as the tests call them: each is the service's method on the world's context, run at once (a refusal
// thrown as the DocketError it is on the wire).
import type { DispatchData } from '#backend/src/core/utils/docket-jobs.ts';
import type { BoardRow, PersonWho } from '#backend/src/features/boards/index.ts';
import type { IssueRow } from '#backend/src/features/issues/index.ts';
import type { Report } from '#backend/src/features/runs/index.ts';
import type { Ctx } from './ctx.ts';
import { go, goAsync } from './legacy/run.ts';

export type { Report };

export const report = (ctx: Ctx, agent: string, input: Report) =>
  goAsync(ctx.services.runsRules.report.report(agent, input));

export const start = (ctx: Ctx, who: PersonWho, issue: IssueRow, board: BoardRow) =>
  goAsync(ctx.services.runsRules.ask.start(who, issue, board));

export const stop = (ctx: Ctx, who: PersonWho, issue: IssueRow) => goAsync(ctx.services.runsRules.ask.stop(who, issue));

export const resume = (ctx: Ctx, who: PersonWho, issue: IssueRow, board: BoardRow) =>
  goAsync(ctx.services.runsRules.ask.resume(who, issue, board));

export const dismissResume = (ctx: Ctx, who: PersonWho, issue: IssueRow) =>
  go(ctx.services.runsRules.ask.dismissResume(who, issue));

export const decide = (ctx: Ctx, who: PersonWho, issue: IssueRow, board: BoardRow, yes: boolean, text: string) =>
  goAsync(ctx.services.runsRules.ask.decide(who, issue, board, yes, text));

export const undo = (ctx: Ctx, who: PersonWho, issue: IssueRow) => goAsync(ctx.services.runsRules.ask.undo(who, issue));

export const mergeOkRan = (ctx: Ctx, runId: string, by: string) =>
  goAsync(ctx.services.runsRules.ask.mergeOkRan(runId, by));

export const pickUp = (ctx: Ctx, board: string) => goAsync(ctx.services.runsRules.card.pickUp(board));

export const callMissed = (ctx: Ctx, d: DispatchData, why: string): void => {
  go(ctx.services.runsRules.requests.missed(d, why));
};

export const scheduleStuck = (ctx: Ctx, runId: string) => ctx.services.runsRules.stuck.schedule(runId);

export const stuckRan = (ctx: Ctx, runId: string): void => {
  go(ctx.services.runsRules.stuck.ran(runId));
};

export const runOf = (ctx: Ctx, issue: IssueRow) => go(ctx.services.runsRules.current.runOf(issue));

export const resumesOf = (ctx: Ctx, agents: string[]) => go(ctx.services.runsRules.ask.resumesOf(agents));
