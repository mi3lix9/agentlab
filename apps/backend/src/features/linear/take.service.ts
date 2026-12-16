// One issue taken from Linear as Linear has it: its fields, status, assignee, links, history and subscribers, made here
// when it is new, and its parent and relations once every issue of the pull is on the board.
import type { Assignee } from '@agentlab/core/docket-model';
import { Context, Effect, Layer } from 'effect';
import { newId } from '@/core/utils/ids.ts';
import { DocketBase } from '@/core/docket-base.ts';
import { isRunning } from '@/core/utils/docket-runs.ts';
import {
  BoardsAccessService,
  BoardsService,
  type BoardRow,
  type LinearPerson,
  type PersonWho,
} from '@/features/boards/index.ts';
import { IssuesEditService, IssuesRunsService, IssuesService, type IssueRow } from '@/features/issues/index.ts';
import { LinearBoardService } from './board.service.ts';
import { LinearCommentsService } from './comments.service.ts';
import { LinearLedgerService } from './ledger.service.ts';
import { keyOwner } from './utils/people.ts';
import type { LinearFailure } from './utils/failures.ts';
import { fieldsOf, isStale, linkChanges, relationChanges } from './utils/pull.ts';
import { statusFor } from './utils/states.ts';
import type { LinearIssue } from './utils/types.ts';

export interface LinearTakeApi {
  // Whether it was taken: false for a version the pull's overlap brought back (a re-sync takes it again on purpose).
  readonly take: (
    board: BoardRow,
    remote: LinearIssue,
    me: LinearPerson,
    fromPull?: boolean,
  ) => Effect.Effect<boolean, LinearFailure>;
  // Linear's relations and parent, once every issue of the pull is on the board: an end only Linear has stays a
  // read-only reference; one gone from Linear goes here.
  readonly takeRelations: (board: BoardRow, remote: LinearIssue) => Effect.Effect<void, LinearFailure>;
}

export class LinearTakeService extends Context.Service<LinearTakeService, LinearTakeApi>()(
  'agentlab/linear/LinearTakeService',
) {
  static readonly make = Effect.gen(function* make() {
    const { now } = yield* DocketBase;
    const runs = yield* IssuesRunsService;
    const boards = yield* BoardsService;
    const access = yield* BoardsAccessService;
    const issues = yield* IssuesService;
    const issueEdit = yield* IssuesEditService;
    const ledger = yield* LinearLedgerService;
    const linear = yield* LinearBoardService;
    const comments = yield* LinearCommentsService;

    const running = (issue: IssueRow) => Effect.map(runs.runOf(issue), isRunning);

    // The board's project for Linear's: the one that follows it, else one of its name (it follows it from now), else new.
    const projectFor = (board: BoardRow, remote: { id: string; name: string } | null) =>
      Effect.gen(function* projectFor() {
        if (!remote) return '';
        const all = yield* boards.projects(board.id);
        const found =
          all.find((p) => p.linear === remote.id) ??
          all.find((p) => !p.linear && p.name.toLowerCase() === remote.name.toLowerCase());
        if (!found) return yield* boards.addProject(board.id, remote.name, remote.id);
        if (!found.linear) yield* boards.linkProject(found.id, remote.id);
        return found.id;
      });

    // Linear's state becomes the issue's status only when it is news: a change no newer than the state Docket last
    // pushed (linear_pushes) is Docket's own echo or older than it, and a change no newer than a Docket edit still
    // waiting to go is overruled by it. Docket's own push in flight echoes as the key's user, so that is never taken
    // either. A move taken never stops a run (its card asks Stop or Keep). A state no person set (an integration, an
    // automation) never moves an issue a run works on: Docket's status goes back.
    const takeMove = (board: BoardRow, issue: IssueRow, remote: LinearIssue, me: LinearPerson, status: string) =>
      Effect.gen(function* takeMove() {
        const change = remote.stateChange;
        const at = Date.parse(change?.at ?? remote.updatedAt);
        if (yield* issues.isOurs(issue.id, 'state', at)) return issue;
        // Linear still shows the state Docket pushed for the status it has now (a push that changed nothing there, as
        // when the status shares its state with another, leaves an older history entry): that is no move
        const last = yield* issues.lastPush(issue.id, 'state');
        if (last && last.value === remote.stateId && last.pushedMs >= issue.entered) return issue;
        const waiting = issue.linearSync.state === 'pending';
        if (waiting && (at <= issue.updated || change?.person?.id === me.id)) return issue;
        const email = change?.person
          ? yield* linear.memberOf(board, me, change.person.id, change.person.email)
          : undefined;
        if (!change?.person && (yield* running(issue))) {
          const theirs = (yield* boards.status(board.id, status))?.name ?? 'another status';
          const ours = (yield* boards.status(board.id, issue.status))?.name ?? '';
          yield* issues.log(
            issue.id,
            'conflict',
            'linear',
            theirs,
            ours,
            'Linear moved it on its own while its run works; it stays',
          );
          yield* issues.pushLinear(board, issue);
          return (yield* issues.byId(issue.id)) ?? issue;
        }
        const who: PersonWho = { kind: 'person', email: email ?? board.owner, admin: false };
        return yield* issueEdit.applyMove(who, issue, board, status, undefined, 'linear', 'linear');
      });

    // The assignee follows Linear's: a member (the key's user is its owner), else Linear's own person, shown
    // read-only. An agent of the person Linear names keeps it: it works for them.
    const takeAssignee = (board: BoardRow, issue: IssueRow, remote: LinearIssue, me: LinearPerson) =>
      Effect.gen(function* takeAssignee() {
        // what Docket pushed, or older
        if (yield* issues.isOurs(issue.id, 'assignee', Date.parse(remote.updatedAt))) return;
        const a = remote.assignee;
        const email = a ? yield* linear.memberOf(board, me, a.id, a.email) : undefined;
        const external = a && !email ? a : null;
        const named: Assignee | null = email ? { kind: 'person', email } : null;
        const kept =
          issue.assignee?.kind === 'agent' &&
          email !== undefined &&
          (yield* access.ownerOf(issue.assignee.agent)) === email;
        const assignee = kept ? issue.assignee : named;
        const was = JSON.stringify(issue.assignee);
        if (JSON.stringify(assignee) !== was || JSON.stringify(external) !== JSON.stringify(issue.linearAssignee)) {
          yield* issues.save(issue.id, { assignee, linearAssignee: external });
        }
        if (JSON.stringify(assignee) === was) return;
        yield* issues.log(
          issue.id,
          'edited',
          'linear',
          issue.assignee ? yield* issues.actorName(issue.assignee) : '',
          a?.name ?? '',
          'assignee',
        );
        if (email) yield* issues.subscribe(issue.id, email);
        // a run or a pending start reacts to it; otherwise a mirrored issue's new assignee is no news to send
        if ((yield* running(issue)) || issue.start) {
          const after = yield* issues.byId(issue.id);
          const by: PersonWho = { kind: 'person', email: keyOwner(board), admin: false };
          if (after) yield* runs.assigned(issue, after, board, by, 'linear');
        }
      });

    // Linear's attachments are the issue's links (a GitHub one its PR); one Linear dropped goes here too.
    const takeLinks = (issue: IssueRow, remote: LinearIssue) =>
      Effect.gen(function* takeLinks() {
        const { set, add, drop } = linkChanges(yield* issues.linkEntries(issue.id), remote.attachments);
        for (const s of set) yield* issues.saveLinkEntry(s.id, { title: s.title, pr: s.pr, linearId: s.linearId });
        for (const a of add) {
          yield* issues.addLinkEntry({
            id: newId(),
            issue: issue.id,
            url: a.url,
            title: a.title,
            pr: a.pr,
            by: 'linear',
            at: now(),
            linearId: a.id,
          });
        }
        for (const id of drop) yield* issues.dropLinkEntry(id);
      });

    // Linear's history of the issue, each entry once, at the time it happened there.
    const takeHistory = (issue: IssueRow, remote: LinearIssue) =>
      Effect.gen(function* takeHistory() {
        for (const h of remote.history) {
          if (yield* issues.hasHistoryFrom(h.id)) continue;
          yield* issues.addHistory({
            issue: issue.id,
            at: Date.parse(h.at) || now(),
            kind: h.kind,
            by: h.by ? `linear:${h.by}` : 'linear',
            from: h.from.slice(0, 200),
            to: h.to.slice(0, 200),
            detail: h.detail.slice(0, 2000),
            linearId: h.id,
          });
        }
      });

    const take: LinearTakeApi['take'] = (board, remote, me, fromPull = false) =>
      Effect.gen(function* take() {
        const local = yield* issues.ofLinear(board.id, remote.id);
        if (isStale(local?.linearSeen ?? 0, remote, fromPull)) return false;
        const fields = fieldsOf(board, remote, yield* projectFor(board, remote.project));
        const status = statusFor(yield* boards.statuses(board.id), {
          id: remote.stateId,
          name: remote.stateName,
          type: remote.stateType,
        });
        const who: PersonWho = { kind: 'person', email: board.owner, admin: false };
        let issue: IssueRow;
        if (!local) {
          if (remote.archived) return true;
          issue = yield* issueEdit.createIssue(
            who,
            board,
            { ...fields, status },
            { creator: { kind: 'person', email: board.owner }, linearId: remote.id },
          );
          yield* issues.log(issue.id, 'synced', 'linear', '', remote.identifier, 'made from Linear');
        } else {
          issue = local;
          const theirs = Date.parse(remote.updatedAt);
          const both = local.linearSync.state === 'pending' && local.linearSeen > 0 && theirs > local.linearSeen;
          if (both && local.updated > theirs) {
            yield* issues.log(
              issue.id,
              'conflict',
              'linear',
              '',
              '',
              'Linear and Docket both changed it; Docket’s change is newer and goes to Linear',
            );
          } else {
            if (both) {
              yield* issues.log(
                issue.id,
                'conflict',
                'linear',
                '',
                '',
                'Linear and Docket both changed it; Linear’s change is newer and was kept',
              );
            }
            issue = yield* issueEdit.applyEdit(who, issue, board, fields, 'linear', true);
            if (issue.status !== status && status) issue = yield* takeMove(board, issue, remote, me, status);
          }
          // an archive in Linear holds whichever side's fields won
          if (remote.archived && !issue.archived) {
            yield* issues.save(issue.id, { archived: true });
            yield* issues.log(issue.id, 'archived', 'linear');
            const archivedIssue = issue;
            yield* runs.archived(archivedIssue, who);
            issue = { ...issue, archived: true };
          }
        }
        const pending = issue.linearSync.state === 'pending';
        yield* issues.save(issue.id, {
          linearKey: remote.identifier,
          linearUrl: remote.url,
          linearSeen: Date.parse(remote.updatedAt),
          cycle: remote.cycle,
          milestone: remote.milestone,
        });
        if (!pending) {
          yield* ledger.pulled(issue.id);
          yield* takeAssignee(board, (yield* issues.byId(issue.id)) ?? issue, remote, me);
        }
        yield* takeLinks(issue, remote);
        yield* takeHistory(issue, remote);
        for (const email of remote.subscribers) {
          const member = yield* linear.memberOf(board, me, '', email);
          if (member) yield* issues.subscribe(issue.id, member);
        }
        if (board.linear.comments) yield* comments.take(board, issue, remote, me);
        return true;
      });

    return {
      take,
      takeRelations: (board, remote) =>
        Effect.gen(function* takeRelations() {
          const issue = yield* issues.ofLinear(board.id, remote.id);
          if (!issue) return;
          const parent = remote.parent ? yield* issues.ofLinear(board.id, remote.parent.id) : undefined;
          const parentId = parent?.id ?? '';
          const linearParent = parent ? null : remote.parent;
          if (parentId !== issue.parent || JSON.stringify(linearParent) !== JSON.stringify(issue.linearParent)) {
            yield* issues.save(issue.id, { parent: parentId, linearParent });
          }
          const rows = yield* issues.relationsAround(issue.id);
          const ids = new Map<string, string>();
          for (const end of remote.relations.flatMap((r) => [r.from.id, r.to.id])) {
            ids.set(end, (yield* issues.ofLinear(board.id, end))?.id ?? '');
          }
          const { set, add, drop } = relationChanges(rows, remote.relations, (id) => ids.get(id) ?? '');
          for (const s of set) {
            yield* issues.saveRelation(s.id, {
              issue: s.issue,
              to: s.to,
              ref: s.ref,
              type: s.type,
              linearId: s.linearId,
            });
          }
          for (const a of add) yield* issues.addRelation({ id: newId(), ...a });
          for (const x of drop) {
            yield* issues.dropRelation(x.id);
            if (x.type === 'blocks' && x.to) yield* runs.unblocked(x.to);
          }
          if (rows.some((x) => x.type === 'blocks' && x.to === issue.id)) yield* runs.unblocked(issue.id);
        }),
    } satisfies LinearTakeService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(LinearLedgerService.layer, LinearBoardService.layer, LinearCommentsService.layer)),
  );
}
