// A board's changes: made, edited, archived, restored and deleted; its members, invitations and grants; its statuses,
// labels, projects, views and pipeline. Each is for who may make it (access.service.ts) and leaves what it touched
// consistent: a change that reaches the board's issues, runs or jobs is one transaction with them.
import { namesBoard } from '@agentlab/core/docket-rules';
import { emailKey } from '@agentlab/core/person-rules';
import { roleAtLeast, type BoardKind, type BoardRole, type EstimateScale } from '@agentlab/core/docket-model';
import { Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import { DocketJobs } from '@/core/docket-jobs.ts';
import { Transaction } from '@/core/transaction.ts';
import { isRunning } from '@/core/utils/docket-runs.ts';
import { newId } from '@/core/utils/ids.ts';
import { oneLine } from '@agentlab/core/text-rules';
import { BoardsAccessService } from './access.service.ts';
import { BoardForbidden, BoardNotFound, BoardRefused } from './errors.ts';
import { BoardsGoneService } from './gone.service.ts';
import { BoardsMentionsService } from './mentions.service.ts';
import { BoardsIssuesService } from './issues.service.ts';
import { BoardsNoticesService } from './notices.service.ts';
import { BoardsPeopleService } from './people.service.ts';
import { BoardsRepository, type NewStatus } from './repository.ts';
import { BoardsRunsService } from './runs.service.ts';
import { BoardsService } from './service.ts';
import type { PipelineSettings } from './schema.ts';
import { boardEdits, newBoard } from './utils/board.ts';
import { DEFAULT_STATUSES, statusProblem, tidyStatuses, type StatusInput } from './utils/statuses.ts';
import type { BoardRow, PersonWho } from './utils/types.ts';

type Refusal = BoardNotFound | BoardForbidden | BoardRefused;

export interface ViewInput {
  id?: string | undefined;
  name: string;
  shared?: boolean | undefined;
  filters: Record<string, unknown>;
  group: string;
  sort: string;
  layout: 'board' | 'list';
}

const MAX_VIEWS = 50;

export class BoardsEditService extends Context.Service<
  BoardsEditService,
  {
    readonly createBoard: (
      who: PersonWho,
      kind: BoardKind,
      key: string,
      name: string,
    ) => Effect.Effect<BoardRow, Refusal>;
    readonly editBoard: (
      who: PersonWho,
      ref: string,
      values: {
        key?: string | undefined;
        name?: string | undefined;
        description?: string | undefined;
        estimates?: EstimateScale | undefined;
      },
    ) => Effect.Effect<BoardRow, Refusal>;
    readonly archiveBoard: (who: PersonWho, ref: string) => Effect.Effect<BoardRow, Refusal>;
    readonly restoreBoard: (who: PersonWho, ref: string) => Effect.Effect<BoardRow, Refusal>;
    // Deleted for good by one of its owners: its jobs cancelled and its agents' runs stopped first, then the board and
    // everything on it in one transaction, then what it keeps outside docket.db. Nothing in Linear changes.
    readonly deleteBoard: (who: PersonWho, ref: string, typed: string) => Effect.Effect<BoardRow, Refusal>;
    readonly setMember: (who: PersonWho, ref: string, email: string, role: BoardRole) => Effect.Effect<void, Refusal>;
    // An owner removes anyone; anyone may leave; the last owner can't.
    readonly removeMember: (who: PersonWho, ref: string, email: string) => Effect.Effect<BoardRow, Refusal>;
    // Someone @mentioned a person not on a team board: its owners decide whether they come in.
    readonly invite: (board: BoardRow, email: string, by: string) => Effect.Effect<boolean>;
    readonly answerInvite: (
      who: PersonWho,
      ref: string,
      email: string,
      accept: boolean,
      role: BoardRole,
    ) => Effect.Effect<string, Refusal>;
    readonly setGrant: (
      who: PersonWho,
      ref: string,
      agent: string,
      level: 'none' | 'read' | 'work',
    ) => Effect.Effect<string, Refusal>;
    // Replace a board's statuses; an issue in a status that went moves to the one with its role, else its type.
    readonly setStatuses: (who: PersonWho, ref: string, rows: StatusInput[]) => Effect.Effect<void, Refusal>;
    readonly setLabels: (
      who: PersonWho,
      ref: string,
      rows: { name: string; color: string }[],
    ) => Effect.Effect<void, Refusal>;
    readonly setProjects: (
      who: PersonWho,
      ref: string,
      rows: { id?: string | undefined; name: string; repo: string }[],
    ) => Effect.Effect<void, Refusal>;
    readonly saveView: (who: PersonWho, ref: string, view: ViewInput) => Effect.Effect<string, Refusal>;
    readonly deleteView: (who: PersonWho, ref: string, id: string) => Effect.Effect<void, Refusal>;
    readonly setPipeline: (
      who: PersonWho,
      ref: string,
      values: { [K in keyof PipelineSettings]?: PipelineSettings[K] | undefined },
    ) => Effect.Effect<PipelineSettings, Refusal>;
  }
>()('agentlab/boards/BoardsEditService') {
  static readonly make = Effect.gen(function* make() {
    const { now, log } = yield* DocketBase;
    const jobs = yield* DocketJobs;
    const people = yield* BoardsPeopleService;
    const issuesAbove = yield* BoardsIssuesService;
    const runsAbove = yield* BoardsRunsService;
    const noticesAbove = yield* BoardsNoticesService;
    const mentionsAbove = yield* BoardsMentionsService;
    const goneAbove = yield* BoardsGoneService;
    const tx = yield* Transaction;
    const repo = yield* BoardsRepository;
    const boards = yield* BoardsService;
    const access = yield* BoardsAccessService;

    const refuse = (message: string) => new BoardRefused({ message });
    const teamBoard = (board: BoardRow) =>
      board.kind === 'private'
        ? Effect.fail(refuse('A private board is yours alone: move issues to a team board to share them.'))
        : Effect.void;
    const inviteNotice = noticesAbove.invited;

    const setMember = (who: PersonWho, ref: string, email: string, role: BoardRole) =>
      Effect.gen(function* setMember() {
        const board = yield* access.boardFor(who, ref, 'owner');
        yield* teamBoard(board);
        const them = emailKey(email);
        if (!(yield* people.inCluster(them))) {
          return yield* refuse(`${them} is not one of this cluster’s people.`);
        }
        const was = yield* boards.roleOn(board, them);
        if (was === 'owner' && role !== 'owner' && (yield* boards.owners(board)).length === 1) {
          return yield* refuse('A board keeps at least one owner: make someone else an owner first.');
        }
        yield* repo.setMember(board.id, them, role);
        if (!was) yield* inviteNotice(them, board, who.email);
        // a member's agents keep no more than what the member's role now allows
        if (!roleAtLeast(role, 'member')) yield* repo.capGrants(board.id, yield* access.agentsOf(them));
      });

    return {
      createBoard: (who, kind, key, name) =>
        Effect.gen(function* createBoard() {
          if (!(yield* people.inCluster(who.email))) {
            return yield* new BoardForbidden({ message: 'You are not one of this cluster’s people.' });
          }
          if (yield* boards.find(key)) return yield* refuse(`${key} is taken: pick another key.`);
          const id = newId();
          const row = newBoard(id, kind, key, oneLine(name), who.email, now());
          const agents = kind === 'team' ? [] : yield* access.agentsOf(who.email);
          const statuses: NewStatus[] = DEFAULT_STATUSES.map((s, n) => ({
            id: newId(),
            board: id,
            ...s,
            position: n,
            linear: '',
          }));
          yield* repo.create(row, kind === 'team' ? who.email : null, agents, statuses);
          return row;
        }),
      editBoard: (who, ref, values) =>
        Effect.gen(function* editBoard() {
          const board = yield* access.boardFor(who, ref, 'owner');
          if (values.key && values.key !== board.key) {
            const other = yield* boards.find(values.key);
            if (other && other.id !== board.id) return yield* refuse(`${values.key} is taken: pick another key.`);
          }
          const set = boardEdits(values);
          yield* tx.atomic(
            Effect.gen(function* edit() {
              yield* repo.update(board.id, set);
              if (set.key && set.key !== board.key) {
                yield* issuesAbove.keepKeys(board.id, board.key);
              }
            }),
          );
          return { ...board, ...set };
        }),
      archiveBoard: (who, ref) =>
        Effect.gen(function* archiveBoard() {
          const board = yield* access.boardFor(who, ref, 'owner');
          yield* repo.update(board.id, { archived: true });
          return { ...board, archived: true };
        }),
      restoreBoard: (who, ref) =>
        Effect.gen(function* restoreBoard() {
          const board = yield* access.ownedBoard(who, ref);
          if (!board.archived) return yield* refuse(`${board.key} is not archived.`);
          yield* repo.update(board.id, { archived: false });
          return { ...board, archived: false };
        }),
      deleteBoard: (who, ref, typed) =>
        Effect.gen(function* deleteBoard() {
          const board = yield* access.ownedBoard(who, ref);
          if (!namesBoard(board, typed)) return yield* refuse(`Type ${board.key} to delete the board.`);
          const by = `person:${who.email}`;
          const ids = yield* issuesAbove.ofBoard(board.id);
          const going = yield* runsAbove.ofIssues(ids);
          yield* Effect.orDie(jobs.linearSchedule(board.id, false));
          yield* Effect.orDie(jobs.cancelFor(board.id, ids, who.email));
          for (const run of going) {
            if (run.mergeAt) yield* Effect.orDie(jobs.undoMerge(run.id));
            // its agent stops the run's chats; the issue is gone by the time it answers
            if (isRunning(run)) {
              yield* Effect.orDie(
                jobs.dispatch({ call: 'stopRun', agent: run.agent, issue: run.issue, input: { runId: run.id, by } }),
              );
            }
          }
          yield* tx.atomic(
            Effect.gen(function* drop() {
              // mention runs and relations have no foreign key yet; everything else goes with the board by cascade
              yield* mentionsAbove.dropOfBoard(board.id);
              yield* issuesAbove.dropRelations(board.id);
              yield* repo.remove(board.id);
            }),
          );
          yield* goneAbove.forget(board.id);
          log.info(`board ${board.key} (${board.id}) deleted by ${who.email}: ${ids.length} issues`);
          return board;
        }),
      setMember,
      removeMember: (who, ref, email) =>
        Effect.gen(function* removeMember() {
          const them = emailKey(email);
          const board = yield* access.boardFor(who, ref, them === who.email ? 'viewer' : 'owner');
          yield* teamBoard(board);
          const role = yield* boards.roleOn(board, them);
          if (!role) return yield* refuse(`${them} is not on this board.`);
          if (role === 'owner' && (yield* boards.owners(board)).length === 1) {
            return yield* refuse('The last owner can’t leave: make someone else an owner first.');
          }
          yield* repo.dropMember(board.id, them, yield* access.agentsOf(them));
          // someone left: their agents stop work on the board
          yield* issuesAbove.dropAgentsOf(who, board, them);
          return board;
        }),
      invite: (board, email, by) =>
        Effect.gen(function* invite() {
          if (board.kind !== 'team' || (yield* boards.roleOn(board, email))) return false;
          if ((yield* boards.invites(board.id)).some((i) => i.email === email)) return false;
          yield* repo.addInvite({ board: board.id, email, by, at: now() });
          for (const owner of yield* boards.owners(board)) yield* inviteNotice(owner, board, by);
          return true;
        }),
      answerInvite: (who, ref, email, accept, role) =>
        Effect.gen(function* answerInvite() {
          const board = yield* access.boardFor(who, ref, 'owner');
          const them = emailKey(email);
          if (!(yield* boards.invites(board.id)).some((i) => i.email === them))
            return yield* refuse('Nobody asked for that.');
          if (!accept) {
            yield* repo.dropInvite(board.id, them);
            return 'Not added.';
          }
          yield* setMember(who, board.id, them, role);
          const named = (yield* people.person(them))?.name;
          return `Added ${named ?? them}.`;
        }),
      setGrant: (who, ref, agent, level) =>
        Effect.gen(function* setGrant() {
          const board = yield* access.boardFor(who, ref, 'viewer');
          if ((yield* access.ownerOf(agent)) !== who.email) {
            return yield* new BoardForbidden({ message: 'You can give a board only to your own agents.' });
          }
          const role = yield* boards.roleOn(board, who.email);
          if (level === 'work' && !roleAtLeast(role, 'member')) {
            return yield* refuse('You can read this board, so your agent can at most read it.');
          }
          if (level === 'none') {
            yield* repo.dropGrant(board.id, agent);
            return `${agent} no longer sees ${board.key}.`;
          }
          yield* repo.setGrant({ board: board.id, agent, level, by: who.email });
          return level === 'work' ? `${agent} works on ${board.key}.` : `${agent} reads ${board.key}.`;
        }),
      setStatuses: (who, ref, rows) =>
        Effect.gen(function* setStatuses() {
          const board = yield* access.boardFor(who, ref, 'owner');
          const checked = tidyStatuses(rows);
          const problem = statusProblem(checked);
          if (problem) return yield* refuse(problem);
          const old = new Map((yield* boards.statuses(board.id)).map((s) => [s.id, s]));
          const kept: NewStatus[] = checked.map((s, n) => ({
            id: s.id && old.has(s.id) ? s.id : newId(),
            board: board.id,
            name: s.name,
            type: s.type,
            color: s.color,
            position: n,
            role: s.role ?? null,
            linear: s.linear ?? old.get(s.id ?? '')?.linear ?? '',
          }));
          yield* tx.atomic(
            Effect.gen(function* replace() {
              yield* repo.saveStatuses(kept);
              const keptStatuses = kept.map((s) => ({ id: s.id, name: s.name, type: s.type, role: s.role ?? null }));
              yield* issuesAbove.moveOrphaned(board.id, keptStatuses, old, `person:${who.email}`);
              yield* repo.pruneStatuses(
                board.id,
                kept.map((s) => s.id),
              );
            }),
          );
        }),
      setLabels: (who, ref, rows) =>
        Effect.gen(function* setLabels() {
          const board = yield* access.boardFor(who, ref, 'member');
          const seen = new Map<string, { name: string; color: string }>();
          for (const r of rows) {
            const name = oneLine(r.name);
            if (name && !seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), { name, color: r.color });
          }
          yield* repo.saveLabels(board.id, [...seen.values()]);
        }),
      setProjects: (who, ref, rows) =>
        Effect.gen(function* setProjects() {
          const board = yield* access.boardFor(who, ref, 'member');
          const before = new Map((yield* boards.projects(board.id)).map((p) => [p.id, p]));
          if (new Set(rows.map((r) => r.name.trim().toLowerCase())).size !== rows.length) {
            return yield* refuse('Two projects share a name.');
          }
          yield* repo.saveProjects(
            board.id,
            rows.map((r) => ({
              id: r.id && before.has(r.id) ? r.id : newId(),
              board: board.id,
              name: r.name.trim(),
              repo: r.repo.trim(),
              linear: before.get(r.id ?? '')?.linear ?? '',
            })),
          );
        }),
      saveView: (who, ref, view) =>
        Effect.gen(function* saveView() {
          const board = yield* access.boardFor(who, ref, 'viewer');
          const shared = view.shared === true;
          const role = yield* boards.roleOn(board, who.email);
          if (shared && !roleAtLeast(role, 'member')) return yield* refuse('Viewers keep their views to themselves.');
          const old = view.id ? yield* repo.view(view.id) : undefined;
          if (old && (old.board !== board.id || (old.person !== who.email && !old.shared))) {
            return yield* new BoardNotFound({ message: 'No such view.' });
          }
          if (old && old.person !== who.email && !roleAtLeast(role, 'member')) {
            return yield* new BoardForbidden({ message: 'You can read this board, not change its shared views.' });
          }
          if (old && old.person !== who.email && !shared && role !== 'owner') {
            return yield* new BoardForbidden({ message: 'Only its maker or a board owner stops sharing a view.' });
          }
          const row = {
            id: old?.id ?? newId(),
            board: board.id,
            person: old?.person ?? who.email,
            shared,
            name: oneLine(view.name),
            filters: view.filters,
            group: view.group,
            sort: view.sort,
            layout: view.layout,
          };
          const mine = (yield* boards.views(board.id, who.email)).filter((v) => v.id !== row.id);
          if (mine.length >= MAX_VIEWS) return yield* refuse(`A board keeps ${MAX_VIEWS} views at most.`);
          yield* repo.saveView(row);
          return row.name;
        }),
      deleteView: (who, ref, id) =>
        Effect.gen(function* deleteView() {
          const board = yield* access.boardFor(who, ref, 'viewer');
          const view = yield* repo.view(id);
          if (!view || view.board !== board.id || (view.person !== who.email && !view.shared)) {
            return yield* new BoardNotFound({ message: 'No such view.' });
          }
          if (view.person !== who.email && (yield* boards.roleOn(board, who.email)) !== 'owner') {
            return yield* new BoardForbidden({ message: 'Only its maker or a board owner removes a shared view.' });
          }
          yield* repo.dropView(id);
        }),
      setPipeline: (who, ref, values) =>
        Effect.gen(function* setPipeline() {
          const board = yield* access.boardFor(who, ref, 'owner');
          const given = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined));
          const pipeline: PipelineSettings = { ...board.pipeline, ...given };
          if (values.agent && (yield* access.ownerOf(values.agent)) !== who.email) {
            return yield* refuse('Pick one of your own agents.');
          }
          if (pipeline.autoPickup && !pipeline.agent) pipeline.agent = (yield* access.agentsOf(who.email))[0] ?? '';
          if (pipeline.autoPickup && !pipeline.agent) return yield* refuse('You have no agent to pick issues up.');
          yield* repo.savePipeline(board.id, pipeline);
          // the pipeline looks at the board's ready issues
          yield* runsAbove.pickUp(board.id);
          return pipeline;
        }),
    } satisfies BoardsEditService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(BoardsAccessService.layer),
    Layer.provide(BoardsService.layer),
    Layer.provide(BoardsRepository.layer),
  );
}
