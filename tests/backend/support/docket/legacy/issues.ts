// The issues feature's old functions as the parts that are not on Effect yet (and the tests) call them.
import type { Actor, Assignee, MoveCause } from '@agentlab/core/docket-model';
import type { toDocket } from '@agentlab/core/docket-link';
import type { z } from 'zod';
import type { BoardRow, PersonWho, StatusRow, Who } from '#backend/src/features/boards/index.ts';
import type {
  BulkValues,
  Fields,
  IssueLink,
  IssueRow,
  LinearRef,
  Lookups,
  NewIssue,
  Push,
  ToolEntry,
} from '#backend/src/features/issues/index.ts';
import type { Ctx } from '#tests/backend/support/docket/ctx.ts';
import { go, goAsync } from './run.ts';

type Split = z.output<(typeof toDocket)['split']['input']>;

export const issueFor = (ctx: Ctx, who: Who, ref: string, needed: 'read' | 'work') =>
  go(ctx.services.issues.issueFor(who, ref, needed));
export const log = (
  ctx: Ctx,
  issue: string,
  kind: string,
  by: Actor | string,
  from = '',
  to = '',
  detail = '',
  opts: { cause?: '' | MoveCause } = {},
): void => {
  go(ctx.services.issues.log(issue, kind, by, from, to, detail, opts));
};
export const nameOf = (ctx: Ctx, key: string) => go(ctx.services.issues.nameOf(key));
export const actorName = (ctx: Ctx, actor: Actor) => go(ctx.services.issues.actorName(actor));
export const historyOf = (ctx: Ctx, issue: string, limit = 300) => go(ctx.services.issues.historyOf(issue, limit));
export const subscribe = (ctx: Ctx, issue: string, email: string, on = true, force = false): void => {
  go(ctx.services.issues.subscribe(issue, email, on, force));
};
export const takeNumber = (ctx: Ctx, board: string) => go(ctx.services.issues.takeNumber(board));
export const positionBefore = (ctx: Ctx, board: string, status: string, before: string | undefined, skip = '') =>
  go(ctx.services.issues.positionBefore(board, status, before, skip));
export const keepKeys = (ctx: Ctx, board: string, oldKey: string): void => {
  go(ctx.services.issues.keepKeys(board, oldKey));
};
export const moveOrphaned = (
  ctx: Ctx,
  board: string,
  kept: Pick<StatusRow, 'id' | 'name' | 'type' | 'role'>[],
  old: Map<string, StatusRow>,
  by: string,
): void => {
  go(ctx.services.issues.moveOrphaned(board, kept, old, by));
};
export const issueBrief = (ctx: Ctx, issue: IssueRow, board: BoardRow) => go(ctx.services.issues.brief(issue, board));

export const refView = (ctx: Ctx, id: string, ref: LinearRef | null) => go(ctx.services.issues.refView(id, ref));
export const relationsOf = (ctx: Ctx, issue: string) => go(ctx.services.issues.relationsOf(issue));
export const duplicateOf = (ctx: Ctx, issue: string) => go(ctx.services.issues.duplicateOf(issue));
export const duplicatesOf = (ctx: Ctx, issues: string[]) => go(ctx.services.issues.duplicatesOf(issues));
export const linksOf = (ctx: Ctx, issue: string) => go(ctx.services.issues.linkViews(issue));
export const archivedOf = (ctx: Ctx, board: BoardRow) => go(ctx.services.issues.archivedOf(board));

// the link to Linear that rides on an issue
export const saveLink = (ctx: Ctx, issue: string, patch: Partial<IssueLink>): void => {
  go(ctx.services.issues.saveLink(issue, patch));
};
export const markPending = (ctx: Ctx, issue: string): void => {
  go(ctx.services.issues.markPending(issue));
};
export const revisionOf = (ctx: Ctx, issue: string) => go(ctx.services.issues.revisionOf(issue));
export const recordPush = (ctx: Ctx, issue: string, field: string, push: Push): void => {
  go(ctx.services.issues.recordPush(issue, field, push));
};
export const lastPush = (ctx: Ctx, issue: string, field: string) => go(ctx.services.issues.lastPush(issue, field));
export const isOurs = (ctx: Ctx, issue: string, field: string, atMs: number) =>
  go(ctx.services.issues.isOurs(issue, field, atMs));

export const checkAssignee = (ctx: Ctx, board: BoardRow, value: Assignee | null) =>
  go(ctx.services.issueEdit.checkAssignee(board, value));
export const createIssue = (
  ctx: Ctx,
  who: Who,
  board: BoardRow,
  input: NewIssue,
  opts: { creator?: Actor; linearId?: string } = {},
) => goAsync(ctx.services.issueEdit.createIssue(who, board, input, opts));
export const editIssue = (ctx: Ctx, who: Who, ref: string, values: Fields, by?: string) =>
  goAsync(ctx.services.issueEdit.editIssue(who, ref, values, by));
export const applyEdit = (
  ctx: Ctx,
  who: Who,
  issue: IssueRow,
  board: BoardRow,
  values: Fields,
  by: string,
  fromLinear = false,
) => goAsync(ctx.services.issueEdit.applyEdit(who, issue, board, values, by, fromLinear));
export const moveIssue = (ctx: Ctx, who: Who, ref: string, statusId: string, before?: string) =>
  goAsync(ctx.services.issueEdit.moveIssue(who, ref, statusId, before));
export const applyMove = (
  ctx: Ctx,
  who: Who,
  issue: IssueRow,
  board: BoardRow,
  statusId: string,
  before: string | undefined,
  by: string,
  cause: MoveCause = who.kind,
) => goAsync(ctx.services.issueEdit.applyMove(who, issue, board, statusId, before, by, cause));
export const archiveIssue = (ctx: Ctx, who: Who, ref: string) => goAsync(ctx.services.issueEdit.archiveIssue(who, ref));
export const unarchiveIssue = (ctx: Ctx, who: Who, ref: string) =>
  goAsync(ctx.services.issueEdit.unarchiveIssue(who, ref));
export const dropAgentsOf = (ctx: Ctx, who: PersonWho, board: BoardRow, email: string) =>
  goAsync(ctx.services.issueEdit.dropAgentsOf(who, board, email));
export const relate = (
  ctx: Ctx,
  who: Who,
  ref: string,
  kind: Parameters<Ctx['services']['issueEdit']['relate']>[2],
  otherRef: string,
) => goAsync(ctx.services.issueEdit.relate(who, ref, kind, otherRef));
export const unrelate = (ctx: Ctx, who: Who, ref: string, relationId: string) =>
  goAsync(ctx.services.issueEdit.unrelate(who, ref, relationId));
export const addLink = (ctx: Ctx, who: Who, ref: string, url: string, title: string) =>
  goAsync(ctx.services.issueEdit.addLink(who, ref, url, title));
export const removeLink = (ctx: Ctx, who: Who, ref: string, linkId: string) =>
  goAsync(ctx.services.issueEdit.removeLink(who, ref, linkId));
export const bulk = (ctx: Ctx, who: Who, refs: string[], values: BulkValues) =>
  goAsync(ctx.services.issueEdit.bulk(who, refs, values));
export const setSubscribed = (ctx: Ctx, who: Who, ref: string, on: boolean) =>
  go(ctx.services.issueEdit.setSubscribed(who, ref, on));
export const split = (ctx: Ctx, agent: string, input: Split) => goAsync(ctx.services.issueEdit.split(agent, input));
export const moveIssues = (ctx: Ctx, who: Who, refs: string[], targetRef: string) =>
  goAsync(ctx.services.issueEdit.moveIssues(who, refs, targetRef));

// what people see of issues and boards
export const lookups = (ctx: Ctx, list: IssueRow[]) => go(ctx.services.issueRead.lookups(list));
export const card = (ctx: Ctx, issue: IssueRow, board: BoardRow, viewer: string, got?: Lookups) =>
  go(ctx.services.issueRead.card(issue, board, viewer, got));
export const issueView = (ctx: Ctx, who: PersonWho, ref: string) => goAsync(ctx.services.issueRead.issue(who, ref));
export const acted = (ctx: Ctx, who: PersonWho, message: string, issue: IssueRow | null) =>
  goAsync(ctx.services.issueRead.acted(who, message, issue));
export const countsOf = (ctx: Ctx, board: BoardRow) => go(ctx.services.boardRead.counts(board));
export const boardView = (ctx: Ctx, who: PersonWho, ref: string) => goAsync(ctx.services.boardRead.board(who, ref));
export const boardsView = (ctx: Ctx, who: PersonWho) => goAsync(ctx.services.boardRead.boards(who));
export const closedPage = (ctx: Ctx, who: PersonWho, ref: string, before: string) =>
  goAsync(ctx.services.boardRead.closed(who, ref, before));
export const toolsView = (ctx: Ctx, who: PersonWho, catalogue: ToolEntry[]) =>
  goAsync(ctx.services.boardRead.tools(who, catalogue));
