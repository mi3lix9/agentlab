// An issue's changes: made, edited (each change in its history), moved between statuses, related, linked, archived, in
// bulk and to another board. A change to an issue's assignee, status or archive also tells the pipeline (runs); one to
// a linked issue goes to Linear. Each leaves what it touched consistent: the bulk change is one transaction.
import type { toDocket } from '@agentlab/core/docket-link';
import {
  actorKey,
  isClosedType,
  type Actor,
  type Assignee,
  type MoveCause,
  type Priority,
} from '@agentlab/core/docket-model';
import { Context, Effect, Layer } from 'effect';
import type { z } from 'zod';
import { Transaction } from '@/core/transaction.ts';
import { newId } from '@/core/utils/ids.ts';
import { DocketBase } from '@/core/docket-base.ts';
import { DocketJobs, HeldJobs, heldJobs } from '@/core/docket-jobs.ts';
import { isRunning } from '@/core/utils/docket-runs.ts';
import {
  BoardNotFound,
  BoardsAccessService,
  BoardsService,
  actorOf,
  cap,
  whoKey,
  type BoardForbidden,
  type BoardRow,
  type StatusMissing,
  type Level,
  type PersonWho,
  type Who,
} from '@/features/boards/index.ts';
import { IssuesCompanionsService } from './companions.service.ts';
import { PeopleService } from '@/features/people/index.ts';
import { IssueForbidden, IssueNotFound, IssueRefused } from './errors.ts';
import { IssuesRepository } from './repository.ts';
import { IssuesNoticesService } from './notices.service.ts';
import { IssuesRunsService } from './runs.service.ts';
import { IssuesService } from './service.ts';
import { checkedPlain, FIELDS, isIssueId, said } from './utils/fields.ts';
import { identifier } from './utils/identifier.ts';
import { NO_LINK } from './utils/linear.ts';
import { NEW_LABEL_COLOR, statusIn } from './utils/move.ts';
import { prOf } from './utils/pr.ts';
import { INVERSE, type RelationKind } from './utils/relations.ts';
import { textOf } from './utils/text.ts';
import type { BulkValues, Field, Fields, IssueRow, IssueValues, MoveOutcome, NewIssue } from './utils/types.ts';

type Split = z.output<(typeof toDocket)['split']['input']>;

// What a change to an issue is refused with.
type Refusal = IssueNotFound | IssueForbidden | IssueRefused | BoardNotFound | BoardForbidden;
interface Picked {
  issue: IssueRow;
  board: BoardRow;
}

export class IssuesEditService extends Context.Service<
  IssuesEditService,
  {
    // Who an issue on `board` may be for: someone on the board, or the agent of someone on it (in one of its
    // companions' roles, as the agent last told Docket of them).
    readonly checkAssignee: (board: BoardRow, value: Assignee | null) => Effect.Effect<Assignee | null, IssueRefused>;
    readonly createIssue: (
      who: Who,
      board: BoardRow,
      input: NewIssue,
      opts?: { creator?: Actor; linearId?: string },
    ) => Effect.Effect<IssueRow, Refusal | StatusMissing>;
    // an issue a person makes on the board of this key or id (as a member at least), with the board
    readonly createOnBoard: (
      who: PersonWho,
      boardRef: string,
      input: NewIssue,
    ) => Effect.Effect<{ board: BoardRow; issue: IssueRow }, Refusal | StatusMissing>;
    readonly editIssue: (who: Who, ref: string, values: Fields, by?: string) => Effect.Effect<IssueRow, Refusal>;
    // The change itself, for a person, an agent or the Linear sync (by: who the history names).
    readonly applyEdit: (
      who: Who,
      issue: IssueRow,
      board: BoardRow,
      values: Fields,
      by: string,
      fromLinear?: boolean,
    ) => Effect.Effect<IssueRow, Refusal>;
    readonly moveIssue: (who: Who, ref: string, statusId: string, before?: string) => Effect.Effect<IssueRow, Refusal>;
    // The move itself; `cause`: who or what moved it (the history keeps it), a person or an agent unless the sync.
    readonly applyMove: (
      who: Who,
      issue: IssueRow,
      board: BoardRow,
      statusId: string,
      before: string | undefined,
      by: string,
      cause?: MoveCause,
    ) => Effect.Effect<IssueRow, Refusal>;
    readonly archiveIssue: (who: Who, ref: string) => Effect.Effect<IssueRow, Refusal>;
    // An archived issue back on its board, as it was; one Linear archived is unarchived there (its sync would archive
    // it again here).
    readonly unarchiveIssue: (who: Who, ref: string) => Effect.Effect<IssueRow, Refusal>;
    // Someone left a team board: their agents may no longer work its issues, so those runs stop and the issues go back
    // to no one.
    readonly dropAgentsOf: (who: PersonWho, board: BoardRow, email: string) => Effect.Effect<void>;
    readonly relate: (who: Who, ref: string, kind: RelationKind, otherRef: string) => Effect.Effect<IssueRow, Refusal>;
    readonly unrelate: (who: Who, ref: string, relationId: string) => Effect.Effect<IssueRow, Refusal>;
    readonly addLink: (who: Who, ref: string, url: string, title: string) => Effect.Effect<IssueRow, Refusal>;
    readonly removeLink: (who: Who, ref: string, linkId: string) => Effect.Effect<IssueRow, Refusal>;
    // One change to many issues, all or none: every value is checked on every issue first, then every issue changes in
    // one transaction, and what they queue (runs started or stopped, notices, Linear pushes) goes once it committed.
    readonly bulk: (who: Who, refs: string[], values: BulkValues) => Effect.Effect<IssueRow[], Refusal>;
    readonly setSubscribed: (who: Who, ref: string, on: boolean) => Effect.Effect<IssueRow, Refusal>;
    // A run's plan the owner OK'd in more than one pull request: its later parts become sub-issues of the run's issue,
    // in the board's backlog, each blocked by the part before it. Made once per part key.
    readonly split: (agent: string, input: Split) => Effect.Effect<{ issues: string[] }, Refusal | StatusMissing>;
    // Moving issues to another board: each gets the target's status of its type, its labels (made there when missing),
    // its people where they can be, a new key (the old one still finds it) and keeps its comments, relations, links
    // and history.
    readonly moveIssues: (who: Who, refs: string[], targetRef: string) => Effect.Effect<MoveOutcome[], Refusal>;
  }
>()('agentlab/issues/IssuesEditService') {
  static readonly make = Effect.gen(function* make() {
    const { now } = yield* DocketBase;
    const jobs = yield* DocketJobs;
    const people = yield* PeopleService;
    const companions = yield* IssuesCompanionsService;
    const runsAbove = yield* IssuesRunsService;
    const noticesAbove = yield* IssuesNoticesService;
    const tx = yield* Transaction;
    const repo = yield* IssuesRepository;
    const issues = yield* IssuesService;
    const boards = yield* BoardsService;
    const access = yield* BoardsAccessService;

    const refuse = (message: string) => new IssueRefused({ message });

    const checkAssignee = (board: BoardRow, value: Assignee | null) =>
      Effect.gen(function* checkAssignee() {
        if (value === null) return null;
        if (value.kind === 'person') {
          if (!(yield* boards.roleOn(board, value.email))) return yield* refuse(`${value.email} is not on this board.`);
          return value;
        }
        const owner = yield* access.ownerOf(value.agent);
        if (!owner) return yield* refuse(`No agent ${value.agent}.`);
        if (!(yield* boards.roleOn(board, owner))) return yield* refuse(`${value.agent}’s owner is not on this board.`);
        if (value.companion) {
          const known = companions.companionsOf([value.agent]).some((h) => h.handle === value.companion);
          if (!known) return yield* refuse(`${value.agent} has no companion @${value.companion}.`);
        }
        return value;
      });

    const parentOk = (board: BoardRow, issue: IssueRow | null, ref: string) =>
      Effect.gen(function* parentOk() {
        if (!ref) return '';
        const parent = yield* issues.find(ref);
        if (!parent || parent.board !== board.id || parent.id === issue?.id) {
          return yield* refuse('Not an issue it can be under.');
        }
        const seen = new Set<string>();
        for (let up = parent.id; up && !seen.has(up);) {
          if (up === issue?.id) return yield* refuse('That issue is under this one.');
          seen.add(up);
          up = yield* repo.parentOf(up);
        }
        return parent.id;
      });

    // A field's value as the issue keeps it, or the refusal why it can't be.
    const checked = (board: BoardRow, issue: IssueRow | null, field: Field, value: unknown) =>
      Effect.gen(function* checked() {
        const text = typeof value === 'string' ? value : '';
        if (field === 'assignee') return yield* checkAssignee(board, (value as Assignee | null | undefined) ?? null);
        if (field === 'parent') return yield* parentOk(board, issue, text);
        if (field === 'project') {
          const found = (yield* boards.projects(board.id)).find(
            (p) => p.id === text || p.name.toLowerCase() === text.toLowerCase(),
          );
          if (text && !found) return yield* refuse('Not one of the board’s projects.');
          return found?.id ?? '';
        }
        const out = checkedPlain(field, value, board.estimates);
        if ('problem' in out) return yield* refuse(out.problem);
        return out.value;
      });

    // A field's value as one line of the history.
    const saying = (value: unknown) =>
      Effect.map(isIssueId(value) ? issues.find(value) : Effect.succeed(undefined), (found) =>
        said(value, found?.title),
      );

    const follower = (assignee: Assignee | null) =>
      assignee?.kind === 'person'
        ? Effect.succeed(assignee.email)
        : assignee
          ? access.ownerOf(assignee.agent)
          : Effect.succeed(undefined);

    // What an agent may do on a board when it makes issues there: its grant, but an agent with open issues on the board
    // keeps what its owner's role allows when that is more.
    const agentWorkLevel = (board: BoardRow, agent: string) =>
      Effect.gen(function* agentWorkLevel() {
        const granted: Level | undefined = yield* boards.agentLevel(board, agent);
        if (granted === 'work' || board.archived || !(yield* issues.hasOpenFor(board.id, agent))) return granted;
        // an owner who left, or only reads, gives it nothing more
        return cap(yield* boards.roleOn(board, (yield* access.ownerOf(agent)) ?? '')) ?? granted;
      });

    const canCreate = (who: Who, board: BoardRow) =>
      Effect.gen(function* canCreate() {
        const role = who.kind === 'person' ? yield* boards.roleOn(board, who.email) : undefined;
        const ok =
          who.kind === 'person'
            ? ['owner', 'member'].includes(role ?? '')
            : (yield* agentWorkLevel(board, who.agent)) === 'work';
        if (ok) return;
        if (who.kind === 'person' && !role) return yield* new BoardNotFound({ message: 'No such board.' });
        return yield* new IssueForbidden({ message: 'You can’t add issues to this board.' });
      });

    const createIssue = (
      who: Who,
      board: BoardRow,
      input: NewIssue,
      opts: { creator?: Actor; linearId?: string } = {},
    ) =>
      Effect.gen(function* createIssue() {
        if (!opts.creator) yield* canCreate(who, board);
        const status = input.status
          ? yield* boards.status(board.id, input.status)
          : yield* boards.roleStatus(board.id, 'backlog');
        if (!status) return yield* refuse('Not a status of this board.');
        if (!opts.linearId && isClosedType(status.type))
          return yield* refuse('New issues go in a status that is not done.');
        const values: Record<string, unknown> = { title: yield* checked(board, null, 'title', input.title) };
        for (const f of FIELDS) {
          if (f !== 'title' && input[f] !== undefined) values[f] = yield* checked(board, null, f, input[f]);
        }
        const creator = opts.creator ?? actorOf(who);
        const at = now();
        const row: IssueRow = {
          id: newId(),
          board: board.id,
          number: yield* issues.takeNumber(board.id),
          title: values['title'] as string,
          body: (values['body'] as string | undefined) ?? '',
          status: status.id,
          position: yield* issues.positionBefore(board.id, status.id, undefined),
          priority: (values['priority'] as Priority | undefined) ?? 0,
          labels: (values['labels'] as string[] | undefined) ?? [],
          project: (values['project'] as string | undefined) ?? '',
          estimate: (values['estimate'] as number | null | undefined) ?? null,
          due: (values['due'] as string | undefined) ?? '',
          parent: (values['parent'] as string | undefined) ?? '',
          assignee:
            (values['assignee'] as Assignee | null | undefined) ??
            (who.kind === 'person' && !opts.creator ? actorOf(who) : null),
          creator,
          part: '',
          start: null,
          approved: null,
          archived: false,
          created: at,
          updated: at,
          entered: at,
          ...NO_LINK,
          linearId: opts.linearId ?? '',
          cycle: null,
          milestone: null,
        };
        // a person's own words; Linear's may be anyone's
        if (creator.kind === 'person' && !opts.linearId) {
          row.approved = { by: creator.email, text: textOf(row) };
        }
        yield* issues.insert(row);
        yield* issues.log(row.id, 'created', actorKey(creator), '', status.name, row.title);
        if (creator.kind === 'person') yield* issues.subscribe(row.id, creator.email);
        const follows = yield* follower(row.assignee);
        if (follows) yield* issues.subscribe(row.id, follows);
        if (
          row.assignee &&
          !(row.assignee.kind === 'person' && creator.kind === 'person' && row.assignee.email === creator.email)
        ) {
          yield* runsAbove.assigned({ ...row, assignee: null }, row, board, who);
        } else if (status.role === 'ready') {
          yield* runsAbove.moved(row, board, 'ready', who);
        }
        if (!opts.linearId) yield* issues.pushLinear(board, row);
        return yield* issues.get(row.id);
      });

    const applyEdit = (who: Who, issue: IssueRow, board: BoardRow, values: Fields, by: string, fromLinear = false) =>
      Effect.gen(function* applyEdit() {
        const set: IssueValues = {};
        for (const f of FIELDS) {
          if (values[f] === undefined) continue;
          const value = yield* checked(board, issue, f, values[f]);
          if (JSON.stringify(value) === JSON.stringify(issue[f])) continue;
          yield* issues.log(issue.id, 'edited', by, yield* saying(issue[f]), yield* saying(value), f);
          Object.assign(set, { [f]: value });
        }
        if (!Object.keys(set).length) return issue;
        if (('title' in set || 'body' in set) && who.kind === 'person' && !fromLinear) {
          set.approved = { by: who.email, text: textOf({ ...issue, ...set }) };
        }
        yield* issues.save(issue.id, { ...set, updated: now() });
        const after = yield* issues.get(issue.id);
        if ('assignee' in set) {
          const follows = yield* follower(after.assignee);
          if (follows) yield* issues.subscribe(issue.id, follows);
          yield* runsAbove.assigned(issue, after, board, who);
        }
        if (!fromLinear) yield* issues.pushLinear(board, after);
        return yield* issues.get(issue.id);
      });

    const applyMove = (
      who: Who,
      issue: IssueRow,
      board: BoardRow,
      statusId: string,
      before: string | undefined,
      by: string,
      cause: MoveCause = who.kind,
    ) =>
      Effect.gen(function* applyMove() {
        const fromLinear = cause === 'linear';
        const to = yield* boards.status(board.id, statusId);
        if (!to) return yield* refuse('Not a status of this board.');
        const beforeId = before ? (yield* issues.find(before))?.id : undefined;
        const at = now();
        const position = yield* issues.positionBefore(board.id, to.id, beforeId, issue.id);
        if (to.id === issue.status) {
          yield* issues.save(issue.id, { position });
          yield* issues.log(issue.id, 'reordered', by, '', '', to.name);
          return yield* issues.get(issue.id);
        }
        const from = yield* boards.status(board.id, issue.status);
        yield* issues.save(issue.id, { status: to.id, position, entered: at, updated: at });
        yield* issues.log(issue.id, 'moved', by, from?.name ?? '', to.name, '', { cause });
        const after = yield* issues.get(issue.id);
        yield* noticesAbove.tellClosed(after, board, from, to, by);
        yield* runsAbove.moved(after, board, to.role, who, cause);
        if (!fromLinear) yield* issues.pushLinear(board, after);
        return yield* issues.get(issue.id);
      });

    const archiveIssue = (who: Who, ref: string) =>
      Effect.gen(function* archiveIssue() {
        const { issue } = yield* issues.issueFor(who, ref, 'work');
        yield* issues.save(issue.id, { archived: true, updated: now() });
        yield* issues.log(issue.id, 'archived', whoKey(who));
        yield* runsAbove.archived(issue, who);
        return yield* issues.get(issue.id);
      });

    // the edits of one change to many issues
    const bulkChange = (who: Who, picked: Picked[], values: BulkValues) =>
      Effect.gen(function* bulkChange() {
        const out: IssueRow[] = [];
        for (const { issue, board } of picked) {
          let now = issue;
          if (values.status !== undefined && values.status !== now.status) {
            now = yield* applyMove(who, now, board, values.status, undefined, whoKey(who));
          }
          const edits: Fields = {};
          for (const f of ['priority', 'assignee', 'estimate', 'due', 'project'] as const) {
            if (values[f] !== undefined) Object.assign(edits, { [f]: values[f] });
          }
          if (values.addLabels || values.removeLabels) {
            const gone = new Set((values.removeLabels ?? []).map((l) => l.toLowerCase()));
            edits.labels = [...now.labels.filter((l) => !gone.has(l.toLowerCase())), ...(values.addLabels ?? [])];
          }
          if (Object.keys(edits).length) now = yield* applyEdit(who, now, board, edits, whoKey(who));
          if (values.archive) now = yield* archiveIssue(who, now.id);
          out.push(now);
        }
        return out;
      });

    const addBlocks = (src: string, to: string, by: string, srcName: string, toName: string) =>
      Effect.gen(function* addBlocks() {
        if (yield* repo.known(src, 'blocks', to)) return;
        yield* repo.addRelation({ id: newId(), issue: src, type: 'blocks', to });
        yield* issues.log(src, 'related', by, 'blocks', toName);
        yield* issues.log(to, 'related', by, 'blocked_by', srcName);
      });

    // where an issue may go: a person's board as a member at least, an agent's one its owner gave it to work on
    const targetFor = (who: Who, ref: string) =>
      Effect.gen(function* targetFor() {
        if (who.kind === 'person') return yield* access.boardFor(who, ref, 'member');
        const board = yield* boards.find(ref);
        if (!board || (yield* boards.agentLevel(board, who.agent)) !== 'work') {
          return yield* new IssueForbidden({
            message: `You can't move issues to ${ref}: list_boards lists the boards you work on.`,
          });
        }
        return board;
      });

    // one issue to the target board, inside the transaction
    const moveOne = (
      who: Who,
      going: { issue: IssueRow; from: BoardRow; outcome: MoveOutcome },
      target: BoardRow,
      moving: Set<string>,
      targetLabels: Map<string, string>,
    ) =>
      Effect.gen(function* moveOne() {
        const { issue, from, outcome } = going;
        const was = yield* boards.status(from.id, issue.status);
        const to = statusIn(was, yield* boards.statuses(target.id));
        if (!to) return yield* refuse(`${target.key} has no status to put it in.`);
        const fromLabels = yield* boards.labels(from.id);
        const names: string[] = [];
        for (const name of issue.labels) {
          const known = targetLabels.get(name.toLowerCase());
          if (known) {
            names.push(known);
            continue;
          }
          const color = fromLabels.find((l) => l.name.toLowerCase() === name.toLowerCase())?.color ?? NEW_LABEL_COLOR;
          yield* boards.addLabel(target.id, name, color);
          targetLabels.set(name.toLowerCase(), name);
          names.push(name);
        }
        const project = (yield* boards.projects(from.id)).find((p) => p.id === issue.project);
        const sameName =
          project &&
          (yield* boards.projects(target.id)).find((p) => p.name.toLowerCase() === project.name.toLowerCase());
        const a = issue.assignee;
        const ownerOfA = a?.kind === 'agent' ? ((yield* access.ownerOf(a.agent)) ?? '') : (a?.email ?? '');
        const assignee = a && (yield* boards.roleOn(target, ownerOfA)) ? a : null;
        const sameTeam = from.linear.on && target.linear.on && from.linear.team === target.linear.team;
        const keepsLinear = issue.linearId !== '' && target.linear.on;
        const parentGoes = !issue.parent || moving.has(issue.parent);
        yield* repo.keepKey(`${from.key}-${issue.number}`, issue.id);
        if (issue.linearKey && !keepsLinear) {
          yield* repo.keepKey(issue.linearKey, issue.id);
          yield* repo.addLinkEntry({
            id: newId(),
            issue: issue.id,
            url: issue.linearUrl,
            title: `${issue.linearKey} in Linear`,
            by: whoKey(who),
            at: now(),
          });
        }
        const number = yield* issues.takeNumber(target.id);
        const at = now();
        yield* issues.save(issue.id, {
          board: target.id,
          number,
          status: to.id,
          position: yield* issues.positionBefore(target.id, to.id, undefined, issue.id),
          labels: names,
          project: sameName ? sameName.id : '',
          assignee,
          linearAssignee: sameTeam ? issue.linearAssignee : null,
          parent: parentGoes ? issue.parent : '',
          start: null,
          // Linear's cycle and milestone are kept on the target board's own rows
          cycle: issue.cycle,
          milestone: issue.milestone,
          entered: at,
          updated: at,
          ...(keepsLinear
            ? sameTeam
              ? {}
              : { linearSync: { state: 'pending' as const, note: '' } }
            : {
                linearId: '',
                linearKey: '',
                linearUrl: '',
                linearSeen: 0,
                // a synced board makes every issue in Linear, so one moved in without a Linear issue is made there
                linearSync: {
                  state: target.linear.on && target.linear.team ? ('pending' as const) : ('' as const),
                  note: '',
                },
              }),
        });
        // its sub-issues that stay behind are no longer under it
        yield* repo.leaveBehind(issue.id, [...moving]);
        const moved = yield* issues.byId(issue.id);
        outcome.moved = true;
        outcome.to = moved ? identifier(target, moved) : `${target.key}-${number}`;
        outcome.why = [
          !assignee && a ? 'its assignee is not on the board' : '',
          project && !sameName ? `${target.key} has no project ${project.name}` : '',
          issue.linearId && !keepsLinear ? 'its Linear issue stays a link; the sync of it stopped' : '',
        ]
          .filter(Boolean)
          .join('; ');
        yield* issues.log(
          issue.id,
          'moved_board',
          whoKey(who),
          outcome.issue,
          outcome.to,
          `from ${from.name} to ${target.name}`,
        );
      });

    return {
      checkAssignee,
      createIssue,
      createOnBoard: (who, boardRef, input) =>
        Effect.gen(function* createOnBoard() {
          const board = yield* access.boardFor(who, boardRef, 'member');
          return { board, issue: yield* createIssue(who, board, input) };
        }),
      editIssue: (who, ref, values, by) =>
        Effect.gen(function* editIssue() {
          const { issue, board } = yield* issues.issueFor(who, ref, 'work');
          return yield* applyEdit(who, issue, board, values, by ?? whoKey(who));
        }),
      applyEdit,
      moveIssue: (who, ref, statusId, before) =>
        Effect.gen(function* moveIssue() {
          const { issue, board } = yield* issues.issueFor(who, ref, 'work');
          if (who.kind === 'agent' && isRunning(yield* runsAbove.runOf(issue))) {
            return yield* refuse('The agent is working on it: only its owner moves it now.');
          }
          return yield* applyMove(who, issue, board, statusId, before, whoKey(who));
        }),
      applyMove,
      archiveIssue,
      unarchiveIssue: (who, ref) =>
        Effect.gen(function* unarchiveIssue() {
          const issue = yield* issues.find(ref);
          if (!issue) return yield* new IssueNotFound({ message: 'No such issue.' });
          const board = yield* access.need(who, issue, 'work');
          if (!issue.archived) return issue;
          if ((yield* repo.lastArchive(issue.id))?.by === 'linear') {
            return yield* refuse('Linear archived it: unarchive it in Linear and it comes back here.');
          }
          yield* issues.save(issue.id, { archived: false, updated: now() });
          yield* issues.log(issue.id, 'unarchived', whoKey(who));
          const after = yield* issues.get(issue.id);
          const role = (yield* boards.status(board.id, after.status))?.role ?? null;
          if (role === 'ready') yield* runsAbove.moved(after, board, role, who);
          return yield* issues.get(issue.id);
        }),
      dropAgentsOf: (who, board, email) =>
        Effect.gen(function* dropAgentsOf() {
          const theirs = yield* access.agentsOf(email);
          if (!theirs.length) return;
          const by = whoKey(who);
          for (const issue of yield* repo.assignedTo(board.id, theirs)) {
            yield* runsAbove.stopRun(issue, by, `its owner left ${board.name}`);
            yield* applyEdit(who, yield* issues.get(issue.id), board, { assignee: null }, by);
          }
        }).pipe(Effect.orDie),
      relate: (who, ref, kind, otherRef) =>
        Effect.gen(function* relate() {
          const { issue, board } = yield* issues.issueFor(who, ref, 'work');
          const other = yield* issues.find(otherRef);
          const usable = other && !other.archived && other.id !== issue.id && (yield* access.canRead(who, other));
          if (!other || !usable) return yield* refuse('Pick another issue.');
          if (other.board !== board.id) return yield* refuse('Relate it to an issue on the same board.');
          const [src, to] = kind === 'blocked_by' ? [other.id, issue.id] : [issue.id, other.id];
          const type = kind === 'blocked_by' ? 'blocks' : kind;
          if (!(yield* repo.known(src, type, to))) {
            yield* repo.addRelation({ id: newId(), issue: src, type, to });
            yield* issues.log(src, 'related', whoKey(who), type, identifier(board, yield* issues.get(to)));
            yield* issues.log(to, 'related', whoKey(who), INVERSE[type], identifier(board, yield* issues.get(src)));
            const first = yield* issues.get(src);
            yield* issues.pushLinear(board, first);
          }
          return yield* issues.get(issue.id);
        }),
      unrelate: (who, ref, relationId) =>
        Effect.gen(function* unrelate() {
          const { issue, board } = yield* issues.issueFor(who, ref, 'work');
          const gone = yield* repo.relation(relationId);
          if (!gone || gone.gone || (gone.issue !== issue.id && gone.to !== issue.id)) {
            return yield* refuse('No such relation.');
          }
          if (!gone.issue || !gone.to) return yield* refuse('Linear keeps that one: change it there.');
          if (gone.linearId) yield* repo.saveRelation(gone.id, { gone: true });
          else yield* repo.dropRelation(relationId);
          yield* issues.log(
            gone.issue,
            'unrelated',
            whoKey(who),
            gone.type,
            identifier(board, yield* issues.get(gone.to)),
          );
          yield* issues.log(
            gone.to,
            'unrelated',
            whoKey(who),
            INVERSE[gone.type],
            identifier(board, yield* issues.get(gone.issue)),
          );
          if (gone.linearId) {
            const first = yield* issues.get(gone.issue);
            yield* issues.pushLinear(board, first);
          }
          const target = gone.to;
          if (gone.type === 'blocks') yield* runsAbove.unblocked(target);
          return yield* issues.get(issue.id);
        }),
      addLink: (who, ref, url, title) =>
        Effect.gen(function* addLink() {
          const { issue, board } = yield* issues.issueFor(who, ref, 'work');
          if (!/^https?:\/\//.test(url)) return yield* refuse('A link is an http(s) URL.');
          if (((yield* issues.linksOf([issue.id])).get(issue.id) ?? []).some((l) => l.url === url)) {
            return yield* refuse('It has that link.');
          }
          const pr = prOf(url);
          const name = title.trim() || (pr ? `${pr.repo}#${pr.number}` : url);
          yield* repo.addLinkEntry({ id: newId(), issue: issue.id, url, title: name, pr, by: whoKey(who), at: now() });
          yield* issues.log(issue.id, 'linked', whoKey(who), '', name, url);
          yield* issues.pushLinear(board, issue);
          return yield* issues.get(issue.id);
        }),
      removeLink: (who, ref, linkId) =>
        Effect.gen(function* removeLink() {
          const { issue, board } = yield* issues.issueFor(who, ref, 'work');
          const link = yield* repo.linkEntry(linkId);
          if (!link || link.gone || link.issue !== issue.id) return yield* refuse('No such link.');
          if (link.linearId) yield* repo.saveLinkEntry(link.id, { gone: true });
          else yield* repo.dropLinkEntry(link.id);
          yield* issues.log(issue.id, 'unlinked', whoKey(who), link.title, '', link.url);
          if (link.linearId) yield* issues.pushLinear(board, issue);
          return yield* issues.get(issue.id);
        }),
      bulk: (who, refs, values) =>
        Effect.gen(function* bulk() {
          const picked: Picked[] = [];
          for (const r of refs) picked.push(yield* issues.issueFor(who, r, 'work'));
          for (const { issue, board } of picked) {
            if (values.status !== undefined && !(yield* boards.status(board.id, values.status))) {
              return yield* refuse('Not a status of this board.');
            }
            for (const f of ['priority', 'assignee', 'estimate', 'due', 'project'] as const) {
              if (values[f] !== undefined) yield* checked(board, issue, f, values[f]);
            }
          }
          // the cluster's new people in first: a rollback must not take the rows it remembers adding
          yield* people.syncPeople();
          const queued = heldJobs();
          const out = yield* Effect.provideService(tx.atomic(bulkChange(who, picked, values)), HeldJobs, queued.held);
          yield* Effect.orDie(queued.send);
          return out;
        }),
      setSubscribed: (who, ref, on) =>
        Effect.gen(function* setSubscribed() {
          if (who.kind !== 'person') return yield* refuse('Only people follow issues.');
          const { issue } = yield* issues.issueFor(who, ref, 'read');
          yield* issues.subscribe(issue.id, who.email, on, true);
          return issue;
        }),
      split: (agent, input) =>
        Effect.gen(function* split() {
          const run = yield* runsAbove.reported(input.runId);
          const owner = yield* access.ownerOf(agent);
          if (!run || run.agent !== agent || !owner) {
            return yield* new IssueNotFound({ message: `No run ${input.runId} of ${agent}.` });
          }
          const parent = yield* issues.byId(run.issue);
          if (!parent) return yield* new IssueNotFound({ message: 'The run has no issue.' });
          const board = yield* boards.byId(parent.board);
          if (!board) return yield* new IssueNotFound({ message: 'No such board.' });
          const who = { kind: 'agent' as const, agent, owner };
          const by = `agent:${agent}`;
          const made: string[] = [];
          let before = parent.id;
          for (const part of input.parts) {
            const known = yield* issues.byPart(part.key);
            const issue =
              known ??
              (yield* createIssue(
                who,
                board,
                { title: part.title, body: part.body, parent: parent.id },
                { creator: { kind: 'agent', agent } },
              ));
            if (!known) yield* issues.save(issue.id, { part: part.key });
            yield* addBlocks(before, issue.id, by, identifier(board, parent), identifier(board, issue));
            made.push(identifier(board, issue));
            before = issue.id;
          }
          return { issues: made };
        }),
      moveIssues: (who, refs, targetRef) =>
        Effect.gen(function* moveIssues() {
          const target = yield* targetFor(who, targetRef);
          const out: MoveOutcome[] = [];
          const going: { issue: IssueRow; from: BoardRow; outcome: MoveOutcome }[] = [];
          for (const ref of refs) {
            const found = yield* Effect.match(issues.issueFor(who, ref, 'work'), {
              onFailure: (e) => ({ why: e.message }),
              onSuccess: (f) => ({ ...f }),
            });
            if ('why' in found) {
              out.push({ issue: ref, moved: false, to: '', why: found.why });
              continue;
            }
            const { issue, board: from } = found;
            const outcome: MoveOutcome = { issue: identifier(from, issue), moved: false, to: '', why: '' };
            out.push(outcome);
            if (from.id === target.id) outcome.why = `It is on ${target.key} already.`;
            else if (isRunning(yield* runsAbove.runOf(issue))) {
              outcome.why = 'Its agent is working on it: stop the run first.';
            } else if (issue.linearId && target.linear.on && (yield* issues.ofLinear(target.id, issue.linearId))) {
              outcome.why = `${target.key} has it already, from Linear.`;
            } else going.push({ issue, from, outcome });
          }
          const moving = new Set(going.map((g) => g.issue.id));
          const targetLabels = new Map((yield* boards.labels(target.id)).map((l) => [l.name.toLowerCase(), l.name]));
          yield* tx.atomic(
            Effect.gen(function* moveAll() {
              for (const one of going) yield* moveOne(who, one, target, moving, targetLabels);
            }),
          );
          for (const { issue, outcome } of going) {
            if (!outcome.moved) continue;
            const after = yield* issues.byId(issue.id);
            if (!after) continue;
            if (after.linearSync.state === 'pending') yield* Effect.orDie(jobs.linearPush(target.id, after.id));
            const role = (yield* boards.status(target.id, after.status))?.role ?? null;
            yield* runsAbove.moved(after, target, role, who);
          }
          if (going.length) yield* runsAbove.pickUp(target.id);
          return out;
        }),
    } satisfies IssuesEditService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(IssuesService.layer),
    Layer.provide(IssuesRepository.layer),
    Layer.provide(BoardsAccessService.layer),
    Layer.provide(BoardsService.layer),
  );
}
