// What an agent's words about an issue become: who it is for, the fields of a change and a new issue.
import { handleOf, type Assignee } from '@agentlab/core/docket-model';
import { Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import {
  BoardsAccessService,
  BoardsService,
  type AgentWho,
  type BoardForbidden,
  type BoardNotFound,
  type BoardRow,
  type StatusMissing,
} from '@/features/boards/index.ts';
import { CompanionsViewService } from '@/features/companions/index.ts';
import {
  IssuesEditService,
  type Fields,
  type IssueForbidden,
  type IssueNotFound,
  type IssueRefused,
  type IssueRow,
} from '@/features/issues/index.ts';
import { PeopleService } from '@/features/people/index.ts';
import { McpRefused } from './errors.ts';
import { DocketMcpScopeService } from './scope.service.ts';
import { DocketMcpViewService } from './view.service.ts';
import { priorityOf, str, type Args } from './utils/args.ts';
import type { Out } from './utils/view.ts';

export class DocketMcpFieldsService extends Context.Service<
  DocketMcpFieldsService,
  {
    readonly assigneeOf: (who: AgentWho, value: unknown) => Effect.Effect<Assignee | null | undefined, McpRefused>;
    readonly fieldsOf: (
      who: AgentWho,
      board: BoardRow,
      args: Args,
      issue: IssueRow | null,
    ) => Effect.Effect<Fields, McpRefused | BoardForbidden>;
    // A new issue, on its parent's board or the one the agent works on, as the tool answers it.
    readonly newIssue: (
      who: AgentWho,
      args: Args,
      parent: IssueRow | null,
    ) => Effect.Effect<
      Out,
      McpRefused | BoardForbidden | BoardNotFound | IssueForbidden | IssueNotFound | IssueRefused | StatusMissing
    >;
  }
>()('agentlab/docket-mcp/DocketMcpFieldsService') {
  static readonly make = Effect.gen(function* make() {
    const { cluster } = yield* DocketBase;
    const boards = yield* BoardsService;
    const access = yield* BoardsAccessService;
    const companions = yield* CompanionsViewService;
    const edit = yield* IssuesEditService;
    const people = yield* PeopleService;
    const scope = yield* DocketMcpScopeService;
    const view = yield* DocketMcpViewService;

    const assigneeOf = (who: AgentWho, value: unknown) =>
      Effect.gen(function* assigneeOf() {
        if (value === undefined) return undefined;
        const ref = handleOf(typeof value === 'string' ? value : '');
        if (!ref || ref === 'none') return null;
        if (ref === 'me' || ref === who.agent) {
          return who.companion
            ? ({ kind: 'agent', agent: who.agent, companion: who.companion } as const)
            : ({ kind: 'agent', agent: who.agent } as const);
        }
        const someone = yield* people.byHandle(ref);
        if (someone) return { kind: 'person', email: someone.email } as const;
        if (yield* access.ownerOf(ref)) return { kind: 'agent', agent: ref } as const;
        const agents = cluster().agents.map((a) => a.id);
        const companion = companions.companionsOf(agents).filter((c) => c.handle === ref);
        if (companion.length === 1 && companion[0]) {
          return { kind: 'agent', agent: companion[0].agent, companion: companion[0].handle } as const;
        }
        return yield* new McpRefused({
          message: `No one called @${ref}: list_members lists whom issues can be for.`,
        });
      });

    const fieldsOf = (who: AgentWho, board: BoardRow, args: Args, issue: IssueRow | null) =>
      Effect.gen(function* fieldsOf() {
        const out: Fields = {};
        if (typeof args['title'] === 'string') out.title = args['title'];
        if (typeof args['description'] === 'string') out.body = args['description'];
        if (typeof args['due'] === 'string') out.due = args['due'];
        const priority = yield* priorityOf(args['priority']);
        if (priority !== undefined) out.priority = priority;
        if (Array.isArray(args['labels'])) out.labels = args['labels'].map(String);
        if (args['estimate'] !== undefined) out.estimate = args['estimate'] as number | null;
        if (typeof args['project'] === 'string') {
          const want = args['project'].trim().toLowerCase();
          const found = (yield* boards.projects(board.id)).find((p) => p.name.toLowerCase() === want || p.id === want);
          out.project = found?.id ?? args['project'];
        }
        const assignee = yield* assigneeOf(who, args['assignee']);
        if (assignee !== undefined) out.assignee = assignee;
        if (typeof args['parent'] === 'string') {
          out.parent = args['parent'] ? (yield* scope.issueOf(who, args, 'parent')).issue.id : '';
        }
        if (issue && (Array.isArray(args['add_labels']) || Array.isArray(args['remove_labels']))) {
          const gone = new Set(
            ((args['remove_labels'] as unknown[] | undefined) ?? []).map((x) => String(x).toLowerCase()),
          );
          const base = out.labels ?? issue.labels;
          out.labels = [
            ...base.filter((l) => !gone.has(l.toLowerCase())),
            ...((args['add_labels'] as unknown[] | undefined) ?? []).map(String),
          ];
        }
        return out;
      });

    return {
      assigneeOf,
      fieldsOf,
      newIssue: (who, args, parent) =>
        Effect.gen(function* newIssue() {
          const board = parent ? yield* access.boardOf(parent) : yield* scope.workBoard(who, str(args, 'board'));
          const status = str(args, 'status')
            ? yield* boards.statusByRef(board.id, str(args, 'status'))
            : yield* boards.roleStatus(board.id, 'backlog');
          if (!status)
            return yield* new McpRefused({ message: `No status ${str(args, 'status')}: list_statuses lists them.` });
          const fields = yield* fieldsOf(who, board, { ...args, parent: undefined }, null);
          // unless it names someone (or 'none'), the issue is for the agent's owner, if they can be assigned on this board
          const owner = yield* access.ownerOf(who.agent);
          if (fields.assignee === undefined && owner && (yield* boards.roleOn(board, owner))) {
            fields.assignee = { kind: 'person', email: owner };
          }
          // a board synced with Linear has every issue in Linear, so this one is made there too
          const linear = board.linear.on && Boolean(board.linear.team);
          const made = yield* edit.createIssue(who, board, {
            ...(parent ? { project: parent.project } : {}),
            ...fields,
            ...(parent ? { parent: parent.id } : {}),
            title: str(args, 'title'),
            status: status.id,
          });
          const where = linear
            ? 'It is made in Linear too, and gets its Linear key there.'
            : 'Docket only: this board is not synced.';
          return { ...(yield* view.brief(who, made)), in_linear: where };
        }),
    } satisfies DocketMcpFieldsService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(DocketMcpScopeService.layer, DocketMcpViewService.layer)),
  );
}
