// What the Docket MCP tools show of an issue: a line's worth of fields for the lists, and the whole of it for get_issue,
// each only as far as the calling agent may read.
import { and, eq } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import {
  assignedTo,
  BoardsAccessService,
  BoardsService,
  whoKey,
  type AgentWho,
  type BoardNotFound,
  type BoardRow,
} from '@/features/boards/index.ts';
import { CommentsService } from '@/features/comments/index.ts';
import { identifier, issues, IssuesService, type IssueRow } from '@/features/issues/index.ts';
import { InboxNoticesService } from '@/features/inbox/index.ts';
import { PeopleService } from '@/features/people/index.ts';
import { DocketMcpRunsService } from './runs.service.ts';
import {
  activityOut,
  hubLink,
  isAddress,
  linksOut,
  PRIORITY_NAMES,
  refOut,
  relationGroupsOf,
  threadsOf,
  tidy,
  when,
  type Out,
  type WholeOpts,
} from './utils/view.ts';

export class DocketMcpViewService extends Context.Service<
  DocketMcpViewService,
  {
    // One issue in a line's worth of fields: what list tools return.
    readonly brief: (who: AgentWho, issue: IssueRow) => Effect.Effect<Out, BoardNotFound>;
    // The whole issue in one answer: what get_issue returns.
    readonly whole: (
      who: AgentWho,
      issue: IssueRow,
      board: BoardRow,
      opts: WholeOpts,
    ) => Effect.Effect<Out, BoardNotFound>;
    // The open blockers by identifier (Linear-only ones too: they are the board's); one the agent may not read is counted.
    readonly blockers: (who: AgentWho, issue: IssueRow) => Effect.Effect<string[], BoardNotFound>;
    // The issue's comment threads, oldest first; `limit` keeps the newest.
    readonly threads: (
      who: AgentWho,
      issue: string,
      limit: number,
      offset?: number,
    ) => Effect.Effect<ReturnType<typeof threadsOf>>;
    readonly activity: (issue: IssueRow, limit: number) => Effect.Effect<Out[]>;
  }
>()('agentlab/docket-mcp/DocketMcpViewService') {
  static readonly make = Effect.gen(function* make() {
    const { cluster } = yield* DocketBase;
    const boards = yield* BoardsService;
    const access = yield* BoardsAccessService;
    const allIssues = yield* IssuesService;
    const comments = yield* CommentsService;
    const people = yield* PeopleService;
    const notices = yield* InboxNoticesService;
    const runs = yield* DocketMcpRunsService;

    const readable = (who: AgentWho, id: string) =>
      Effect.gen(function* readable() {
        if (!id) return true; // only in Linear: shown as the board's sync keeps it
        const other = yield* allIssues.byId(id);
        return other !== undefined && !other.archived && (yield* access.canRead(who, other));
      });

    const assigneeView = (issue: IssueRow): Effect.Effect<Out | null> =>
      Effect.gen(function* assigneeView() {
        const a = issue.assignee;
        if (a?.kind === 'person') {
          const p = yield* people.person(a.email);
          return tidy({ kind: 'person', name: p?.name ?? a.email, handle: p?.handle ? `@${p.handle}` : '' });
        }
        if (a?.kind === 'agent') {
          return tidy({
            kind: 'agent',
            agent: a.agent,
            companion: a.companion ? `@${a.companion}` : '',
            name: yield* allIssues.actorName(a),
          });
        }
        if (issue.linearAssignee)
          return { kind: 'linear', name: issue.linearAssignee.name, note: 'in Linear only, read-only' };
        return null;
      });

    const blockers = (who: AgentWho, issue: IssueRow) =>
      Effect.gen(function* blockers() {
        const open = new Set(yield* runs.waitingOn(issue.id));
        const ends = (yield* allIssues.relationsOf(issue.id)).filter(
          (r) => r.type === 'blocked_by' && open.has(r.identifier),
        );
        const shown: string[] = [];
        for (const r of ends) if (yield* readable(who, r.issue)) shown.push(r.identifier);
        const hidden = ends.length - shown.length;
        return hidden ? [...shown, `${hidden} issue${hidden > 1 ? 's' : ''} you can't see`] : shown;
      });

    const brief = (who: AgentWho, issue: IssueRow) =>
      Effect.gen(function* brief() {
        const board = yield* access.boardOf(issue);
        const status = yield* boards.status(board.id, issue.status);
        const parent = issue.parent ? yield* allIssues.byId(issue.parent) : undefined;
        const run = yield* runs.current(issue);
        return tidy({
          identifier: identifier(board, issue),
          title: issue.title,
          board: board.key,
          status: status?.name ?? '',
          status_type: status?.type ?? '',
          closed: yield* runs.closed(issue),
          priority: issue.priority ? PRIORITY_NAMES[issue.priority] : '',
          assignee: yield* assigneeView(issue),
          mine: assignedTo(issue, who.agent),
          labels: issue.labels,
          project: (yield* boards.projects(board.id)).find((p) => p.id === issue.project)?.name ?? '',
          cycle: issue.cycle ? issue.cycle.name || `Cycle ${issue.cycle.number}` : '',
          estimate: issue.estimate,
          due: issue.due,
          parent: parent && (yield* readable(who, parent.id)) ? identifier(board, parent) : '',
          waiting_on: yield* blockers(who, issue),
          stage: run?.stage ?? '',
          updated: when(issue.updated),
          url: hubLink(cluster(), `/docket/${identifier(board, issue)}`),
        });
      });

    const threads = (who: AgentWho, issue: string, limit: number, offset = 0) =>
      Effect.map(comments.commentsOf(issue, whoKey(who)), (all) => threadsOf(all, who, limit, offset));

    const activity = (issue: IssueRow, limit: number) =>
      Effect.gen(function* activity() {
        const projects = new Map((yield* boards.projects(issue.board)).map((p) => [p.id, p.name]));
        const entries = yield* allIssues.historyOf(issue.id);
        // people by name, as the hub shows them
        const names = new Map<string, string>();
        for (const h of entries) {
          for (const value of [h.from, h.to]) {
            if (isAddress(value) && !names.has(value)) {
              names.set(value, (yield* people.person(value))?.name ?? 'someone');
            }
          }
        }
        // projects by name, as the hub shows them
        const shown = (value: string, field: string) => {
          if (isAddress(value)) return names.get(value) ?? 'someone';
          return field === 'project' ? (projects.get(value) ?? value) : value;
        };
        return activityOut(entries, limit, shown);
      });

    return {
      brief,
      blockers,
      threads,
      activity,
      whole: (who, issue, board, opts) =>
        Effect.gen(function* whole() {
          const kids: IssueRow[] = [];
          for (const k of yield* allIssues.where(and(eq(issues.parent, issue.id), eq(issues.archived, false)))) {
            if (yield* access.canRead(who, k)) kids.push(k);
          }
          kids.sort((a, b) => a.number - b.number);
          const run = yield* runs.current(issue);
          const project = (yield* boards.projects(board.id)).find((p) => p.id === issue.project);
          const said = yield* threads(who, issue.id, opts.comments);
          const parentOk = issue.linearParent !== null || (yield* readable(who, issue.parent));
          let done = 0;
          for (const k of kids) if (yield* runs.closed(k)) done++;
          const related = [];
          for (const r of yield* allIssues.relationsOf(issue.id)) if (yield* readable(who, r.issue)) related.push(r);
          const rows = (yield* allIssues.linksOf([issue.id])).get(issue.id) ?? [];
          const links = [];
          for (const l of rows) links.push({ ...l, byName: yield* allIssues.nameOf(l.by) });
          const subs = [];
          for (const k of kids) {
            subs.push({
              ...refOut(yield* allIssues.refView(k.id, null)),
              ...tidy({ assignee: (yield* assigneeView(k))?.['name'] }),
            });
          }
          const followers = [];
          for (const email of yield* notices.followers(issue.id)) {
            followers.push((yield* people.person(email))?.name ?? 'someone');
          }
          return tidy({
            ...(yield* brief(who, issue)),
            description: issue.body,
            board: tidy({ key: board.key, name: board.name, kind: board.kind }),
            project: project
              ? tidy({ name: project.name, repo: project.repo, milestone: issue.milestone?.name ?? '' })
              : null,
            cycle: issue.cycle
              ? tidy({
                  number: issue.cycle.number,
                  name: issue.cycle.name,
                  starts: issue.cycle.starts.slice(0, 10),
                  ends: issue.cycle.ends.slice(0, 10),
                })
              : null,
            creator: yield* allIssues.actorName(issue.creator),
            created: when(issue.created),
            linear: issue.linearKey ? { key: issue.linearKey, url: issue.linearUrl } : null,
            parent:
              (issue.parent || issue.linearParent) && parentOk
                ? refOut(yield* allIssues.refView(issue.parent, issue.linearParent))
                : null,
            sub_issues: kids.length ? { progress: `${done} of ${kids.length} closed`, issues: subs } : null,
            relations: relationGroupsOf(related),
            links: linksOut(links, run),
            run:
              run || issue.start
                ? tidy({
                    agent: run ? (run.companion ? `${run.agent} as @${run.companion}` : run.agent) : '',
                    stage: run?.stage ?? '',
                    step: run?.detail ?? '',
                    attempt: run?.attempt,
                    asks: run?.ask ? `${run.ask.kind}: ${run.ask.text}` : '',
                    pending_start: issue.start
                      ? `${issue.start.state}: ${issue.start.about ? yield* runs.startWhy(issue.start.about) : issue.start.why}`
                      : '',
                    started: run ? when(run.started) : '',
                  })
                : null,
            subscribers: followers,
            comments: said.comments,
            threads: said.threads,
            older_threads: said.older || undefined,
            history: yield* activity(issue, opts.history),
          });
        }),
    } satisfies DocketMcpViewService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(DocketMcpRunsService.layer));
}
