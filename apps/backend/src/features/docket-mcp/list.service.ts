// list_issues and list_my_issues: the issues the agent sees, filtered like Linear, ordered and paged.
import { handleOf } from '@agentlab/core/docket-model';
import { Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import {
  BoardsAccessService,
  BoardsService,
  type AgentWho,
  type BoardForbidden,
  type BoardNotFound,
} from '@/features/boards/index.ts';
import { identifier, type IssueRow } from '@/features/issues/index.ts';
import { PeopleService } from '@/features/people/index.ts';
import { McpRefused } from './errors.ts';
import { DocketMcpRunsService } from './runs.service.ts';
import { DocketMcpScopeService } from './scope.service.ts';
import { DocketMcpViewService } from './view.service.ts';
import { cursorOf, num, priorityOf, str, type Args } from './utils/args.ts';
import { assigneeFilter, ordered, sinceOf } from './utils/issue-list.ts';
import { tidy } from './utils/view.ts';

export class DocketMcpListService extends Context.Service<
  DocketMcpListService,
  {
    readonly listIssues: (
      who: AgentWho,
      args: Args,
    ) => Effect.Effect<Record<string, unknown>, McpRefused | BoardNotFound | BoardForbidden>;
  }
>()('agentlab/docket-mcp/DocketMcpListService') {
  static readonly make = Effect.gen(function* make() {
    const { now } = yield* DocketBase;
    const boards = yield* BoardsService;
    const access = yield* BoardsAccessService;
    const people = yield* PeopleService;
    const runs = yield* DocketMcpRunsService;
    const scope = yield* DocketMcpScopeService;
    const view = yield* DocketMcpViewService;
    return {
      listIssues: (who, args) =>
        Effect.gen(function* listIssues() {
          const query = str(args, 'query').toLowerCase();
          const board = str(args, 'board') ? yield* boards.find(str(args, 'board')) : undefined;
          if (str(args, 'board') && !board) {
            return yield* new McpRefused({ message: `No board ${str(args, 'board')}: list_boards lists yours.` });
          }
          const wantStatus = str(args, 'status').toLowerCase();
          const label = str(args, 'label').toLowerCase();
          const project = str(args, 'project').toLowerCase();
          const cycle = str(args, 'cycle').toLowerCase();
          const priority = yield* priorityOf(args['priority']);
          const parent = str(args, 'parent') ? (yield* scope.issueOf(who, args, 'parent')).issue.id : '';
          const since = str(args, 'updated_since') ? yield* sinceOf(now(), str(args, 'updated_since')) : 0;
          const named =
            args['assignee'] === undefined ? undefined : yield* people.byHandle(handleOf(str(args, 'assignee')));
          const person =
            args['assignee'] === undefined ? undefined : assigneeFilter(who, str(args, 'assignee'), named?.email);
          const today = new Date(now()).toISOString().slice(0, 10);
          const found: IssueRow[] = [];
          for (const i of yield* scope.visible(who)) {
            const b = yield* access.boardOf(i);
            const status = yield* boards.status(b.id, i.status);
            if (board && b.id !== board.id) continue;
            if (wantStatus && status?.name.toLowerCase() !== wantStatus && status?.type !== wantStatus) continue;
            const shut = yield* runs.closed(i);
            if (args['closed'] === true ? !shut : shut && (args['closed'] === false || !wantStatus)) continue;
            if (label && !i.labels.some((l) => l.toLowerCase() === label)) continue;
            if (project) {
              const p = (yield* boards.projects(b.id)).find((x) => x.id === i.project);
              if (!p || (p.name.toLowerCase() !== project && p.id !== project)) continue;
            }
            if (cycle) {
              const c = i.cycle;
              if (!c) continue;
              const current = c.starts.slice(0, 10) <= today && today <= c.ends.slice(0, 10);
              if (!(cycle === 'current' ? current : String(c.number) === cycle || c.name.toLowerCase() === cycle))
                continue;
            }
            if (priority !== undefined && i.priority !== priority) continue;
            if (typeof args['blocked'] === 'boolean' && (yield* runs.waitingOn(i.id)).length > 0 !== args['blocked'])
              continue;
            if (parent && i.parent !== parent) continue;
            if (since && i.updated < since) continue;
            if (person && !person(i)) continue;
            if (query && !`${identifier(b, i)} ${i.title} ${i.body}`.toLowerCase().includes(query)) continue;
            found.push(i);
          }
          const sorted = ordered(found, str(args, 'order_by') || 'updated');
          const from = yield* cursorOf(args);
          const limit = num(args, 'limit', 25, 100);
          const page = sorted.slice(from, from + limit);
          const next = from + limit < sorted.length ? String(from + limit) : '';
          const shown = [];
          for (const i of page) shown.push(yield* view.brief(who, i));
          return { issues: shown, total: sorted.length, ...tidy({ next_cursor: next }) };
        }),
    } satisfies DocketMcpListService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(DocketMcpRunsService.layer, DocketMcpScopeService.layer, DocketMcpViewService.layer)),
  );
}
