// The mentions feature's services as the tests call them: each run at once over the world's Ctx.
import type { MentionCall, MentionReport } from '#backend/src/features/mentions/index.ts';
import type { Ctx } from '#tests/backend/support/docket/ctx.ts';
import { go, goAsync } from './run.ts';

export const askCompanion = (ctx: Ctx, a: Parameters<Ctx['services']['mentionViews']['ask']>[0]) =>
  goAsync(ctx.services.mentionViews.ask(a));
export const mentionReport = (ctx: Ctx, agent: string, input: MentionReport) =>
  goAsync(ctx.services.mentionReports.report(agent, input));
export const mentionsOf = (ctx: Ctx, issue: string) => go(ctx.services.mentionViews.mentionsOf(issue));
export const mentionUnreached = (ctx: Ctx, d: MentionCall, why: string) =>
  goAsync(ctx.services.mentionReports.unreached(d, why));
export const mentionRetrying = (ctx: Ctx, d: MentionCall): void => {
  go(ctx.services.mentionViews.retrying(d));
};
