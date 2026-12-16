// The comments feature's old functions as the parts that are not on Effect yet (and the tests) call them.
import type { BoardRow, PersonWho, Who } from '#backend/src/features/boards/index.ts';
import type { CommentAuthor, CommentOptions, CommentRow } from '#backend/src/features/comments/index.ts';
import type { IssueRow } from '#backend/src/features/issues/index.ts';
import type { Ctx } from '#tests/backend/support/docket/ctx.ts';
import { go, goAsync } from './run.ts';

export const comment = (ctx: Ctx, who: Who, ref: string, body: string, parent = '', id?: string) =>
  goAsync(ctx.services.commentsEdit.comment(who, ref, body, parent, id));
export const editComment = (ctx: Ctx, who: Who, id: string, text: string) =>
  goAsync(ctx.services.commentsEdit.editComment(who, id, text));
export const deleteComment = (ctx: Ctx, who: Who, id: string) =>
  goAsync(ctx.services.commentsEdit.deleteComment(who, id));
export const resolveThread = (ctx: Ctx, who: Who, id: string, resolved: boolean) =>
  goAsync(ctx.services.commentsEdit.resolveThread(who, id, resolved));
export const react = (ctx: Ctx, who: Who, id: string, emoji: string, on?: boolean) =>
  go(ctx.services.commentsEdit.react(who, id, emoji, on));
export const shareComment = (ctx: Ctx, who: PersonWho, id: string) =>
  goAsync(ctx.services.commentsEdit.shareComment(who, id));
export const insertComment = (
  ctx: Ctx,
  issue: IssueRow,
  author: CommentAuthor,
  text: string,
  parent: string,
  opts: CommentOptions = {},
): CommentRow => go(ctx.services.commentsEdit.insertComment(issue, author, text, parent, opts));
export const tellFollowers = (ctx: Ctx, issue: IssueRow, board: BoardRow, row: CommentRow, skip: ReadonlySet<string>) =>
  goAsync(ctx.services.commentsEdit.tellFollowers(issue, board, row, skip));
export const rootOf = (ctx: Ctx, issue: string, parent: string) => go(ctx.services.commentsEdit.rootOf(issue, parent));
export const commentsOf = (ctx: Ctx, issue: string, viewer = '') => go(ctx.services.comments.commentsOf(issue, viewer));
export const reactionsOf = (ctx: Ctx, comment: string, viewer = '') =>
  go(ctx.services.comments.reactionsView(comment, viewer));
