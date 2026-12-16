// The notices service as the tests call it: each call run at once, over the Ctx a test world made.
import { Effect } from 'effect';
import type { Ctx } from './ctx.ts';

export const docketInbox = (ctx: Ctx, email: string, limit?: number) =>
  Effect.runSync(ctx.services.inboxNotices.docketInbox(email, limit));
export const docketNeeds = (ctx: Ctx, email: string) => Effect.runPromise(ctx.services.inboxNotices.docketNeeds(email));
export const markNotice = (ctx: Ctx, email: string, id: number, read: boolean) =>
  Effect.runSync(ctx.services.inboxNotices.markNotice(email, id, read));
export const dismissNotice = (ctx: Ctx, email: string, id: number) =>
  Effect.runSync(ctx.services.inboxNotices.dismissNotice(email, id));
export const readInbox = (ctx: Ctx, email: string, issue?: string) =>
  Effect.runSync(ctx.services.inboxNotices.readInbox(email, issue));
export const followers = (ctx: Ctx, issue: string) => Effect.runSync(ctx.services.inboxNotices.followers(issue));
