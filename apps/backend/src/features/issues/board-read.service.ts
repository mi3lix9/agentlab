// What people see of boards: their boards with counts, a board whole with its issues as cards, a page of its closed
// issues, and what each agent's tools are. Admins see the counts of boards they are not on, never what is on them.
import type { Board, Counts, IssueCard } from '@agentlab/core/docket';
import { ESTIMATES, REACTIONS, type Tool } from '@agentlab/core/docket-model';
import { repoFolder } from '@agentlab/core/docket-repo';
import { Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import { DocketJobs } from '@/core/docket-jobs.ts';
import {
  BoardsAccessService,
  BoardsService,
  type BoardForbidden,
  type BoardNotFound,
  type BoardRow,
  type PersonWho,
} from '@/features/boards/index.ts';
import type { CompanionViewApi } from '@/features/companions/index.ts';
import { IssuesCompanionsService } from './companions.service.ts';
import { PeopleService } from '@/features/people/index.ts';
import { IssuesReadService } from './read.service.ts';
import { IssuesRunsService } from './runs.service.ts';
import { IssuesService } from './service.ts';
import {
  CLOSED_DAYS,
  CLOSED_PAGE,
  DAY_MS,
  closedBefore,
  closedAt,
  closedIds,
  countsOf,
  pageStart,
  versionOf,
} from './utils/board-view.ts';

export interface ToolEntry {
  name: Tool;
  title: string;
  description: string;
  writes: boolean;
}

interface BoardLine {
  id: string;
  key: string;
  name: string;
  kind: BoardRow['kind'];
  role: 'owner' | 'member' | 'viewer';
  counts: Counts;
  linear: boolean;
  members: number;
}

type Refusal = BoardNotFound | BoardForbidden;

export class IssuesBoardReadService extends Context.Service<
  IssuesBoardReadService,
  {
    // a person's boards with their counts; admins also get every board they are not on, as counts only
    readonly boards: (who: PersonWho) => Effect.Effect<{
      boards: BoardLine[];
      archived: { id: string; key: string; name: string; kind: BoardRow['kind']; linear: boolean; issues: number }[];
      others: { id: string; kind: BoardRow['kind']; label: string; counts: Counts }[];
      me: { email: string; handle: string; name: string };
    }>;
    readonly board: (who: PersonWho, ref: string) => Effect.Effect<Board, Refusal>;
    // one page of the board's closed issues closed before `before` ("<closed at>:<id>"), newest first
    readonly closed: (
      who: PersonWho,
      ref: string,
      before: string,
    ) => Effect.Effect<{ issues: IssueCard[]; next: string }, Refusal>;
    readonly counts: (board: BoardRow) => Effect.Effect<Counts>;
    readonly tools: (
      who: PersonWho,
      catalogue: ToolEntry[],
    ) => Effect.Effect<{
      tools: ToolEntry[];
      agents: ReturnType<CompanionViewApi['agentSets']>;
      companions: ReturnType<CompanionViewApi['companionsOf']>;
    }>;
  }
>()('agentlab/issues/IssuesBoardReadService') {
  static readonly make = Effect.gen(function* make() {
    const { now } = yield* DocketBase;
    const jobs = yield* DocketJobs;
    const people = yield* PeopleService;
    const companions = yield* IssuesCompanionsService;
    const runsAbove = yield* IssuesRunsService;
    const issues = yield* IssuesService;
    const reads = yield* IssuesReadService;
    const boards = yield* BoardsService;
    const access = yield* BoardsAccessService;

    const counts = (board: BoardRow) =>
      Effect.gen(function* counts() {
        const live = yield* issues.counted(board.id);
        const runs = yield* runsAbove.runsOf(live);
        return countsOf(yield* boards.statuses(board.id), live, runs);
      });

    const memberList = (board: BoardRow) =>
      Effect.gen(function* memberList() {
        const rows =
          board.kind === 'private' ? [{ email: board.owner, role: 'owner' as const }] : yield* boards.members(board.id);
        const team = [];
        for (const m of rows) {
          const p = yield* people.person(m.email);
          team.push({ email: m.email, handle: p?.handle ?? '', name: p?.name ?? m.email, role: m.role });
        }
        return team.sort((a, b) => a.name.localeCompare(b.name));
      });

    // The calls about these issues that wait on another try or ran out of them, newest first.
    const troubles = (ids: Set<string>) =>
      Effect.gen(function* troubles(): Effect.fn.Return<Board['jobs']> {
        const found = [...(yield* Effect.orDie(jobs.list('retrying'))), ...(yield* Effect.orDie(jobs.list('failed')))];
        return found
          .filter((j) => ids.has(j.issue))
          .sort((a, b) => b.view.createdAt - a.view.createdAt)
          .map((j) => ({ issue: j.issue, job: j.view }));
      });

    const assignable = (team: { email: string; name: string; handle: string }[]) =>
      Effect.gen(function* assignable() {
        const out: Board['assignable'] = [];
        for (const m of team) {
          out.push({ assignee: { kind: 'person', email: m.email }, name: m.name, handle: m.handle, owner: m.email });
          for (const agent of yield* access.agentsOf(m.email)) {
            out.push({ assignee: { kind: 'agent', agent }, name: agent, handle: agent, owner: m.email });
            for (const c of companions.companionsOf([agent])) {
              out.push({
                assignee: { kind: 'agent', agent, companion: c.handle },
                name: `${c.name} (${agent})`,
                handle: c.handle,
                owner: m.email,
              });
            }
          }
        }
        return out;
      });

    // the cluster's people who are not yet on the team
    const others = (team: { email: string }[]) =>
      Effect.gen(function* others() {
        const out = [];
        for (const email of (yield* people.emailsOf()).filter((e) => !team.some((m) => m.email === e))) {
          const p = yield* people.person(email);
          out.push({ email, handle: p?.handle ?? '', name: p?.name ?? email });
        }
        return out;
      });

    const invited = (invites: { email: string; by: string; at: number }[]) =>
      Effect.gen(function* invited() {
        const out = [];
        for (const i of invites) out.push({ email: i.email, by: yield* people.displayName(i.by), at: i.at });
        return out;
      });

    const board = (who: PersonWho, ref: string) =>
      Effect.gen(function* board() {
        yield* people.syncPeople();
        const found = yield* access.boardFor(who, ref, 'viewer');
        const role = (yield* boards.roleOn(found, who.email)) ?? 'viewer';
        const all = yield* boards.statuses(found.id);
        const shut = closedIds(all);
        const since = now() - CLOSED_DAYS * DAY_MS;
        const every = (yield* issues.live(found.id)).sort((a, b) => a.position - b.position);
        const list = every.filter((i) => !shut.has(i.status) || closedAt(i) >= since);
        const older = every.length - list.length;
        const got = yield* reads.lookups(list);
        const team = yield* memberList(found);
        const mine = yield* access.agentsOf(who.email);
        const me = yield* people.person(who.email);
        const visibleGrants = (yield* boards.grants(found.id))
          .filter((g) => role === 'owner' || g.by === who.email)
          .map((g) => ({ agent: g.agent, owner: g.by, level: g.level }));
        const repos = role === 'owner' ? companions.reposOf(mine) : []; // for its Repository setting
        const invites = role === 'owner' ? yield* boards.invites(found.id) : [];
        const cards: IssueCard[] = [];
        for (const i of list) cards.push(yield* reads.card(i, found, who.email, got));
        const view: Omit<Board, 'version'> = {
          board: {
            id: found.id,
            key: found.key,
            name: found.name,
            kind: found.kind,
            description: found.description,
            role,
            estimates: found.estimates,
            pipeline: {
              ...found.pipeline,
              agent: found.pipeline.agent ?? '',
              autoPickup: found.pipeline.autoPickup ?? false,
            },
            linear: {
              state: found.linear.on ? found.linear.state : 'off',
              team: found.linear.team,
              label: found.linear.label,
              comments: found.linear.comments,
              note: found.linear.note,
              at: found.linear.at,
              teams: role === 'owner' ? found.linear.teams : [],
              me: found.linear.me?.name ?? '',
              repair: found.linear.repair ?? { state: '', done: 0, total: 0, changed: 0, at: 0, note: '' },
            },
          },
          statuses: all.map((s) => ({ ...s, count: every.filter((i) => i.status === s.id).length })),
          labels: yield* boards.labels(found.id),
          projects: (yield* boards.projects(found.id)).map((p) => ({ id: p.id, name: p.name, repo: p.repo })),
          views: (yield* boards.views(found.id, who.email)).map((v) => ({
            id: v.id,
            name: v.name,
            shared: v.shared,
            filters: v.filters,
            group: v.group,
            sort: v.sort,
            layout: v.layout,
          })),
          members: team,
          people: role === 'owner' && found.kind === 'team' ? yield* others(team) : [],
          invites: yield* invited(invites),
          grants: visibleGrants,
          assignable: yield* assignable(team),
          companions: companions.companionsOf(mine),
          issues: cards,
          closed: { since, older, next: older ? `${since}:` : '' },
          jobs: yield* troubles(new Set(list.map((i) => i.id))),
          me: { email: who.email, handle: me?.handle ?? '', name: me?.name ?? who.email, agents: mine },
          repos,
          repoFolder: repoFolder(found.pipeline.repo, repos),
          scale: [...ESTIMATES[found.estimates]],
          reactions: [...REACTIONS],
        };
        const { closed: _moving, ...rest } = view;
        return { ...view, version: versionOf(rest, older) };
      });

    return {
      boards: (who) =>
        Effect.gen(function* boardsOf() {
          yield* people.syncPeople();
          const me = yield* people.person(who.email);
          const lines: BoardLine[] = [];
          for (const { board: b, role } of yield* boards.boardsOf(who.email)) {
            lines.push({
              id: b.id,
              key: b.key,
              name: b.name,
              kind: b.kind,
              role,
              counts: yield* counts(b),
              linear: b.linear.on,
              members: (yield* memberList(b)).length,
            });
          }
          const others = [];
          for (const b of who.admin ? yield* boards.all(false) : []) {
            if (yield* boards.roleOn(b, who.email)) continue;
            others.push({
              id: b.id,
              kind: b.kind,
              label:
                b.kind === 'private' ? `${yield* people.displayName(b.owner)}’s private board` : `${b.key} ${b.name}`,
              counts: yield* counts(b),
            });
          }
          // the archived boards a person owns, newest first, with how many issues each holds
          const archived = [];
          const gone = (yield* boards.all(true)).sort((a, b) => b.created - a.created);
          for (const b of gone) {
            if ((yield* boards.roleOn(b, who.email)) !== 'owner') continue;
            archived.push({
              id: b.id,
              key: b.key,
              name: b.name,
              kind: b.kind,
              linear: b.linear.on,
              issues: yield* issues.count(b.id),
            });
          }
          return {
            boards: lines,
            archived,
            others,
            me: { email: who.email, handle: me?.handle ?? '', name: me?.name ?? who.email },
          };
        }),
      board,
      closed: (who, ref, before) =>
        Effect.gen(function* closed() {
          const found = yield* access.boardFor(who, ref, 'viewer');
          const shut = closedIds(yield* boards.statuses(found.id));
          const [at, id] = pageStart(before, now());
          const older = closedBefore(yield* issues.liveIn(found.id, [...shut]), at, id);
          const page = older.slice(0, CLOSED_PAGE);
          const got = yield* reads.lookups(page.map((c) => c.issue));
          const cards: IssueCard[] = [];
          for (const c of page) cards.push(yield* reads.card(c.issue, found, who.email, got));
          const last = page.at(-1);
          return { issues: cards, next: last && older.length > CLOSED_PAGE ? `${last.at}:${last.issue.id}` : '' };
        }),
      counts,
      tools: (who, catalogue) =>
        Effect.gen(function* tools() {
          const mine = yield* access.agentsOf(who.email);
          return { tools: catalogue, agents: companions.agentSets(mine), companions: companions.companionsOf(mine) };
        }),
    } satisfies IssuesBoardReadService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(IssuesReadService.layer),
    Layer.provide(IssuesService.layer),
    Layer.provide(BoardsAccessService.layer),
    Layer.provide(BoardsService.layer),
  );
}
