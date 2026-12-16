// Pushing to Linear: an issue as it is here, made in Linear when it is not there yet, then its links and comments.
import { Cause, Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import { BoardsAccessService, BoardsService } from '@/features/boards/index.ts';
import { IssuesService, type IssueRow } from '@/features/issues/index.ts';
import { LinearBoardService } from './board.service.ts';
import { LinearCommentsService } from './comments.service.ts';
import { LinearLedgerService } from './ledger.service.ts';
import type { LinearFailure } from './utils/failures.ts';
import { assigneeIdOf, inputOf, noteOf } from './utils/push.ts';
import type { LinearApi } from './utils/types.ts';

export interface LinearPushApi {
  // One push: the issue as it is now (made in Linear if it is not there yet), then the comments Linear lacks. The
  // values sent go to the ledger with Linear's own time for them; the push settles only the revision it read, so an
  // edit made meanwhile stays pending for the push it queued.
  readonly push: (board: string, issue: string) => Effect.Effect<void, LinearFailure>;
}

export class LinearPushService extends Context.Service<LinearPushService, LinearPushApi>()(
  'agentlab/linear/LinearPushService',
) {
  static readonly make = Effect.gen(function* make() {
    const { now } = yield* DocketBase;
    const boards = yield* BoardsService;
    const access = yield* BoardsAccessService;
    const issues = yield* IssuesService;
    const ledger = yield* LinearLedgerService;
    const linear = yield* LinearBoardService;
    const comments = yield* LinearCommentsService;

    // the Linear id of an issue here ('' : it is not in Linear)
    const remoteIdOf = (id: string) => Effect.map(issues.byId(id), (row) => row?.linearId ?? '');

    // The relations and links Linear lacks, or still has after they went here.
    const pushLinks = (api: LinearApi, issue: IssueRow) =>
      Effect.gen(function* pushLinks() {
        for (const r of yield* issues.relationsAround(issue.id)) {
          if (r.gone) {
            yield* api.deleteRelation(r.linearId);
            yield* issues.dropRelation(r.id);
            continue;
          }
          if (r.linearId) continue;
          const from = r.issue ? yield* remoteIdOf(r.issue) : (r.ref?.id ?? '');
          const to = r.to ? yield* remoteIdOf(r.to) : (r.ref?.id ?? '');
          if (!from || !to) continue; // its other end is not in Linear
          yield* issues.saveRelation(r.id, { linearId: yield* api.createRelation(from, to, r.type) });
        }
        for (const l of yield* issues.linkEntries(issue.id)) {
          if (l.gone) {
            yield* api.deleteLink(l.linearId);
            yield* issues.dropLinkEntry(l.id);
          } else if (!l.linearId) {
            yield* issues.saveLinkEntry(l.id, { linearId: yield* api.createLink(issue.linearId, l.url, l.title) });
          }
        }
      });

    return {
      push: (boardId, issueId) =>
        Effect.gen(function* push() {
          const board = yield* linear.fresh(boardId);
          const issue = yield* issues.byId(issueId);
          if (!issue || !board.linear.on || !board.linear.team) return;
          const api = yield* linear.apiFor(board);
          const rev = yield* issues.revisionOf(issue.id);
          const send = Effect.gen(function* send() {
            const { states, labels } = yield* api.states(board.linear.team);
            const labelIds = new Map(labels.map((l) => [l.name.toLowerCase(), l.id]));
            const me = yield* linear.meOf(api, board);
            const users = issue.assignee ? yield* api.users() : [];
            const email =
              issue.assignee?.kind === 'agent' ? yield* access.ownerOf(issue.assignee.agent) : issue.assignee?.email;
            const assigneeId = assigneeIdOf(board, issue, email, me, users);
            const projects = issue.project ? yield* boards.projects(board.id) : [];
            const input = {
              ...inputOf(
                board,
                issue,
                yield* boards.status(board.id, issue.status),
                states,
                labelIds,
                issue.parent ? yield* remoteIdOf(issue.parent) : '',
                projects.find((p) => p.id === issue.project),
              ),
              ...(assigneeId === undefined ? {} : { assigneeId }),
            };
            const remote = issue.linearId
              ? yield* api.updateIssue(issue.linearId, { ...input, teamId: board.linear.team })
              : yield* api.createIssue(board.linear.team, input);
            if (!issue.linearId)
              yield* issues.log(issue.id, 'synced', 'linear', '', remote.identifier, 'made in Linear');
            const pushedMs = now();
            const remoteUpdatedMs = Date.parse(remote.updatedAt);
            yield* issues.recordPush(issue.id, 'state', { value: input.stateId, pushedMs, remoteUpdatedMs });
            if (assigneeId !== undefined) {
              yield* issues.recordPush(issue.id, 'assignee', { value: assigneeId ?? '', pushedMs, remoteUpdatedMs });
            }
            yield* issues.saveLink(issue.id, {
              linearId: remote.id,
              linearKey: remote.identifier,
              linearUrl: remote.url,
              linearSeen: remoteUpdatedMs,
            });
            yield* ledger.endPush(issue.id, rev, { ok: true });
            yield* pushLinks(api, { ...issue, linearId: remote.id });
            if (board.linear.comments) yield* comments.push(api, issue.id, remote.id);
          });
          yield* Effect.tapCause(send, (cause) =>
            ledger.endPush(issue.id, rev, { ok: false, note: noteOf(Cause.squash(cause)) }),
          );
        }),
    } satisfies LinearPushService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(LinearLedgerService.layer, LinearBoardService.layer, LinearCommentsService.layer)),
  );
}
