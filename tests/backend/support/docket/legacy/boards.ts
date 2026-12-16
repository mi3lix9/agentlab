// The boards feature's old functions as the parts that are not on Effect yet (and the tests) call them.
import type { BoardKind, BoardRole } from '@agentlab/core/docket-model';
import type {
  BoardRow,
  Level,
  PersonWho,
  PipelineSettings,
  StatusInput,
  Who,
} from '#backend/src/features/boards/index.ts';
import type { IssueRow } from '#backend/src/features/issues/index.ts';
import type { Ctx } from '#tests/backend/support/docket/ctx.ts';
import { go, goAsync } from './run.ts';

export const ownerOf = (ctx: Ctx, agent: string) => go(ctx.services.boardsAccess.ownerOf(agent));
export const agentsOf = (ctx: Ctx, email: string) => go(ctx.services.boardsAccess.agentsOf(email));
export const boardFor = (ctx: Ctx, who: PersonWho, ref: string, needed: BoardRole) =>
  go(ctx.services.boardsAccess.boardFor(who, ref, needed));
export const ownedBoard = (ctx: Ctx, who: PersonWho, ref: string) => go(ctx.services.boardsAccess.ownedBoard(who, ref));
export const boardOf = (ctx: Ctx, issue: IssueRow) => go(ctx.services.boardsAccess.boardOf(issue));
export const canRead = (ctx: Ctx, who: Who, issue: IssueRow) => go(ctx.services.boardsAccess.canRead(who, issue));
export const issueLevel = (ctx: Ctx, who: Who, issue: IssueRow, board: BoardRow): Level | undefined =>
  go(ctx.services.boardsAccess.issueLevel(who, issue, board));
export const need = (ctx: Ctx, who: Who, issue: IssueRow, needed: Level) =>
  go(ctx.services.boardsAccess.need(who, issue, needed));

export const createBoard = (ctx: Ctx, who: PersonWho, kind: BoardKind, key: string, name: string) =>
  go(ctx.services.boardsEdit.createBoard(who, kind, key, name));
export const editBoard = (
  ctx: Ctx,
  who: PersonWho,
  ref: string,
  values: Parameters<Ctx['services']['boardsEdit']['editBoard']>[2],
) => go(ctx.services.boardsEdit.editBoard(who, ref, values));
export const archiveBoard = (ctx: Ctx, who: PersonWho, ref: string) =>
  go(ctx.services.boardsEdit.archiveBoard(who, ref));
export const restoreBoard = (ctx: Ctx, who: PersonWho, ref: string) =>
  go(ctx.services.boardsEdit.restoreBoard(who, ref));
export const deleteBoard = (ctx: Ctx, who: PersonWho, ref: string, typed: string) =>
  goAsync(ctx.services.boardsEdit.deleteBoard(who, ref, typed));
export const setMember = (ctx: Ctx, who: PersonWho, ref: string, email: string, role: BoardRole) =>
  goAsync(ctx.services.boardsEdit.setMember(who, ref, email, role));
export const removeMember = (ctx: Ctx, who: PersonWho, ref: string, email: string) =>
  goAsync(ctx.services.boardsEdit.removeMember(who, ref, email));
export const invite = (ctx: Ctx, board: BoardRow, email: string, by: string) =>
  goAsync(ctx.services.boardsEdit.invite(board, email, by));
export const answerInvite = (ctx: Ctx, who: PersonWho, ref: string, email: string, accept: boolean, role: BoardRole) =>
  goAsync(ctx.services.boardsEdit.answerInvite(who, ref, email, accept, role));
export const setGrant = (ctx: Ctx, who: PersonWho, ref: string, agent: string, level: 'none' | 'read' | 'work') =>
  goAsync(ctx.services.boardsEdit.setGrant(who, ref, agent, level));
export const setStatuses = (ctx: Ctx, who: PersonWho, ref: string, rows: StatusInput[]): void => {
  go(ctx.services.boardsEdit.setStatuses(who, ref, rows));
};
export const setLabels = (ctx: Ctx, who: PersonWho, ref: string, rows: { name: string; color: string }[]): void => {
  go(ctx.services.boardsEdit.setLabels(who, ref, rows));
};
export const setProjects = (
  ctx: Ctx,
  who: PersonWho,
  ref: string,
  rows: { id?: string | undefined; name: string; repo: string }[],
): void => {
  go(ctx.services.boardsEdit.setProjects(who, ref, rows));
};
export const saveView = (
  ctx: Ctx,
  who: PersonWho,
  ref: string,
  view: Parameters<Ctx['services']['boardsEdit']['saveView']>[2],
): void => {
  go(ctx.services.boardsEdit.saveView(who, ref, view));
};
export const deleteView = (ctx: Ctx, who: PersonWho, ref: string, id: string): void => {
  go(ctx.services.boardsEdit.deleteView(who, ref, id));
};
export const setPipeline = (
  ctx: Ctx,
  who: PersonWho,
  ref: string,
  values: { [K in keyof PipelineSettings]?: PipelineSettings[K] | undefined },
) => goAsync(ctx.services.boardsEdit.setPipeline(who, ref, values));
