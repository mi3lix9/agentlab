// The board tools: the boards an agent works on and what each holds (statuses, labels, projects, cycles, members), read
// through the boards and issues services.
import { ESTIMATES, isClosedType } from '@agentlab/core/docket-model';
import { agentsOf } from '@agentlab/platform/cluster';
import { Context, Effect, Layer } from 'effect';
import { z } from 'zod';
import { DocketBase } from '@/core/docket-base.ts';
import { BoardsService } from '@/features/boards/index.ts';
import { CompanionsViewService } from '@/features/companions/index.ts';
import { IssuesBoardReadService, IssuesService, type IssueRow } from '@/features/issues/index.ts';
import { PeopleService } from '@/features/people/index.ts';
import { DocketMcpRunsService } from './runs.service.ts';
import { DocketMcpScopeService } from './scope.service.ts';
import { BOARD } from './utils/args.ts';
import type { Def } from './utils/tool.ts';
import { tidy } from './utils/view.ts';

export class DocketMcpBoardsMcp extends Context.Service<DocketMcpBoardsMcp, { readonly tools: Record<string, Def> }>()(
  'agentlab/docket-mcp/DocketMcpBoardsMcp',
  {
    make: Effect.gen(function* make() {
      const { now, cluster } = yield* DocketBase;
      const boards = yield* BoardsService;
      const companions = yield* CompanionsViewService;
      const allIssues = yield* IssuesService;
      const counts = yield* IssuesBoardReadService;
      const people = yield* PeopleService;
      const runs = yield* DocketMcpRunsService;
      const scope = yield* DocketMcpScopeService;
      const tools: Record<string, Def> = {
        list_boards: {
          title: 'List boards',
          description:
            'Your boards (Docket’s teams): key, name, team or private, what you may do there, open counts, Linear sync, the pipeline and estimate scale; and you.',
          needs: ['board_info'],
          input: z.object({}),
          run: (who) =>
            Effect.gen(function* listBoards() {
              const you = yield* allIssues.actorName(
                who.companion
                  ? { kind: 'agent', agent: who.agent, companion: who.companion }
                  : { kind: 'agent', agent: who.agent },
              );
              const known: Record<string, unknown>[] = [];
              for (const { board, level, whole: given } of yield* scope.knownBoards(who)) {
                known.push(
                  tidy({
                    key: board.key,
                    name: board.name,
                    kind: board.kind,
                    description: board.description,
                    you_may: level === 'work' ? 'read, comment, create, edit, move' : 'read, comment',
                    sees: given ? 'every issue' : 'only the issues assigned to you',
                    open: yield* counts.counts(board),
                    linear: board.linear.on ? `synced with Linear team ${board.linear.team}` : '',
                    pipeline: board.pipeline.on
                      ? `on: starts ${board.pipeline.start === 'auto' ? 'by itself' : "on its agent owner's Start"}${board.pipeline.autoPickup ? `, auto pickup by ${board.pipeline.agent}` : ''}`
                      : 'off',
                    estimates: [...ESTIMATES[board.estimates]],
                  }),
                );
              }
              return {
                you,
                boards: known,
                priorities: { 0: 'none', 1: 'urgent', 2: 'high', 3: 'medium', 4: 'low' },
                companions: companions.companionsOf([who.agent]).map((c) => ({ handle: `@${c.handle}`, name: c.name })),
              };
            }),
        },
        list_statuses: {
          title: 'List statuses',
          description:
            'A board’s statuses in order, each with its type (backlog, unstarted, started, completed, canceled), its pipeline role, and whether it is closed.',
          needs: ['board_info'],
          input: z.object({ board: BOARD }),
          run: (who, args) =>
            scope.perBoard(who, args, 'statuses', (b) =>
              Effect.map(boards.statuses(b.id), (rows) =>
                rows.map((s) => tidy({ name: s.name, type: s.type, role: s.role, closed: isClosedType(s.type) })),
              ),
            ),
        },
        list_labels: {
          title: 'List labels',
          description: 'A board’s labels.',
          needs: ['board_info'],
          input: z.object({ board: BOARD }),
          run: (who, args) =>
            scope.perBoard(who, args, 'labels', (b) =>
              Effect.map(boards.labels(b.id), (rows) => rows.map((l) => l.name)),
            ),
        },
        list_projects: {
          title: 'List projects',
          description:
            'A board’s projects: name, repository, Linear milestones, and how many issues are open and closed.',
          needs: ['board_info'],
          input: z.object({ board: BOARD }),
          run: (who, args) =>
            scope.perBoard(who, args, 'projects', (b) =>
              Effect.gen(function* listProjects() {
                const all = yield* allIssues.live(b.id);
                const out: Record<string, unknown>[] = [];
                for (const p of yield* boards.projects(b.id)) {
                  const its = all.filter((i) => i.project === p.id);
                  let done = 0;
                  for (const i of its) if (yield* runs.closed(i)) done++;
                  out.push(
                    tidy({
                      name: p.name,
                      repo: p.repo,
                      milestones: [...new Set(its.map((i) => i.milestone?.name ?? '').filter(Boolean))],
                      open: its.length - done,
                      closed: done,
                    }),
                  );
                }
                return out;
              }),
            ),
        },
        list_cycles: {
          title: 'List cycles',
          description: 'A board’s cycles as Linear has them (read-only), newest first, the current one marked.',
          needs: ['board_info'],
          input: z.object({ board: BOARD }),
          run: (who, args) =>
            scope.perBoard(who, args, 'cycles', (b) =>
              Effect.gen(function* listCycles() {
                const today = new Date(now()).toISOString().slice(0, 10);
                const seen = new Map<string, { cycle: NonNullable<IssueRow['cycle']>; open: number; closed: number }>();
                for (const i of yield* allIssues.inBoard(b.id)) {
                  if (!i.cycle || i.archived) continue;
                  const row = seen.get(i.cycle.id) ?? { cycle: i.cycle, open: 0, closed: 0 };
                  if (yield* runs.closed(i)) row.closed++;
                  else row.open++;
                  seen.set(i.cycle.id, row);
                }
                return [...seen.values()]
                  .sort((x, y) => y.cycle.number - x.cycle.number)
                  .map(({ cycle, open, closed: done }) =>
                    tidy({
                      number: cycle.number,
                      name: cycle.name,
                      starts: cycle.starts.slice(0, 10),
                      ends: cycle.ends.slice(0, 10),
                      current:
                        cycle.starts.slice(0, 10) <= today && today <= cycle.ends.slice(0, 10) ? true : undefined,
                      open,
                      closed: done,
                    }),
                  );
              }),
            ),
        },
        list_members: {
          title: 'List members',
          description:
            'Whom a board’s issues can be for: its people (@handle, role), their agents and companions, and the Linear people (read-only) its synced issues name.',
          needs: ['board_info'],
          input: z.object({ board: BOARD }),
          run: (who, args) =>
            scope.perBoard(who, args, 'members', (b) =>
              Effect.gen(function* listMembers() {
                const emails = b.kind === 'private' ? [b.owner] : (yield* boards.members(b.id)).map((m) => m.email);
                const out: Record<string, unknown>[] = [];
                for (const email of emails) {
                  const p = yield* people.person(email);
                  out.push({
                    kind: 'person',
                    name: p?.name ?? 'someone',
                    handle: `@${p?.handle ?? ''}`,
                    role: yield* boards.roleOn(b, email),
                  });
                  for (const agent of agentsOf(cluster(), email)) {
                    const theirs = companions.companionsOf([agent]).map((c) => `@${c.handle} (${c.name})`);
                    out.push(
                      tidy({
                        kind: 'agent',
                        agent,
                        owner: p?.name ?? 'someone',
                        companions: theirs,
                        you: agent === who.agent || undefined,
                      }),
                    );
                  }
                }
                // the Linear people its synced issues name who are not on the board
                const linear = new Map<string, string>();
                for (const i of yield* allIssues.inBoard(b.id)) {
                  if (!i.assignee && i.linearAssignee) linear.set(i.linearAssignee.id, i.linearAssignee.name);
                }
                for (const name of new Set(linear.values()))
                  out.push({ kind: 'linear', name, note: 'in Linear only: shown, not assignable' });
                return out;
              }),
            ),
        },
      };
      return { tools };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(DocketMcpRunsService.layer, DocketMcpScopeService.layer)),
  );
}
