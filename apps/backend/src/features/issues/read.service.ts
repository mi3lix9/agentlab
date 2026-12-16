// What people see of an issue: its card on a board, and the issue whole with its comments, history, relations and links.
import type { Issue, IssueCard } from '@agentlab/core/docket';
import { actorKey } from '@agentlab/core/docket-model';
import { Context, Effect, Layer } from 'effect';
import { DocketJobs } from '@/core/docket-jobs.ts';
import { closedIn, resumeOf } from '@/core/utils/docket-runs.ts';
import {
  BoardsAccessService,
  BoardsService,
  type BoardForbidden,
  type BoardNotFound,
  type BoardRow,
  type PersonWho,
} from '@/features/boards/index.ts';
import { IssuesCommentsService } from './comments.service.ts';
import type { IssueNotFound } from './errors.ts';
import { IssuesMentionsService } from './mentions.service.ts';
import { IssuesRunsService } from './runs.service.ts';
import { IssuesService } from './service.ts';
import { cardOf, type Lookups } from './utils/card.ts';
import type { ArchivedView, IssueRow } from './utils/types.ts';

export class IssuesReadService extends Context.Service<
  IssuesReadService,
  {
    // What cards read besides their issue rows, read once for all of these issues.
    readonly lookups: (list: IssueRow[]) => Effect.Effect<Lookups>;
    // One issue's card; a board passes `got`, the lookups of all its issues.
    readonly card: (issue: IssueRow, board: BoardRow, viewer: string, got?: Lookups) => Effect.Effect<IssueCard>;
    // the issue whole, for a person who may read it
    readonly issue: (
      who: PersonWho,
      ref: string,
    ) => Effect.Effect<Issue, IssueNotFound | BoardNotFound | BoardForbidden>;
    // the board's live issues whose text holds the words
    readonly search: (
      who: PersonWho,
      board: string,
      words: string,
    ) => Effect.Effect<{ ids: string[] }, BoardNotFound | BoardForbidden>;
    // the board's archived issues, last archived first
    readonly archived: (
      who: PersonWho,
      board: string,
    ) => Effect.Effect<{ issues: ArchivedView[] }, BoardNotFound | BoardForbidden>;
    // What a change answers: its message and, when it touched an issue, that issue's card as the person sees it now.
    readonly acted: (
      who: PersonWho,
      message: string,
      issue: IssueRow | null,
    ) => Effect.Effect<{ message: string; issue: IssueCard | null }, IssueNotFound | BoardNotFound | BoardForbidden>;
  }
>()('agentlab/issues/IssuesReadService') {
  static readonly make = Effect.gen(function* make() {
    const jobs = yield* DocketJobs;
    const runsAbove = yield* IssuesRunsService;
    const commentsAbove = yield* IssuesCommentsService;
    const mentionsAbove = yield* IssuesMentionsService;
    const issues = yield* IssuesService;
    const boards = yield* BoardsService;
    const access = yield* BoardsAccessService;

    const lookups = (list: IssueRow[]) =>
      Effect.gen(function* lookups() {
        const ids = list.map((i) => i.id);
        const kids = new Map<string, string[]>();
        for (const k of yield* issues.statusesUnder(ids)) kids.set(k.parent, [...(kids.get(k.parent) ?? []), k.status]);
        const names = new Map<string, string>();
        for (const i of list) {
          if (i.assignee && !names.has(actorKey(i.assignee))) {
            names.set(actorKey(i.assignee), yield* issues.actorName(i.assignee));
          }
        }
        return {
          kids,
          blockers: yield* runsAbove.waitingOnAll(ids),
          runs: yield* runsAbove.runsOf(list),
          links: yield* issues.linksOf(ids),
          comments: yield* commentsAbove.counts(ids),
          duplicates: yield* issues.duplicatesOf(ids),
          names,
          statusOf: yield* boards.statusLookup([...new Set(list.map((i) => i.board))]),
        } satisfies Lookups;
      });

    const card = (issue: IssueRow, board: BoardRow, viewer: string, given?: Lookups) =>
      Effect.gen(function* card() {
        const got = given ?? (yield* lookups([issue]));
        const run = got.runs.get(issue.id);
        const owner = issue.assignee?.kind === 'agent' ? issue.assignee.agent : (run?.agent ?? '');
        const about = issue.start?.state === 'ask' ? issue.start.about : undefined;
        return cardOf(issue, board, viewer, got, {
          done: (status: string) => closedIn(got.statusOf, { board: issue.board, status }),
          ownerEmail: (yield* access.ownerOf(owner)) ?? '',
          startText: about ? yield* runsAbove.startWhy(about) : issue.start?.state === 'ask' ? issue.start.why : '',
          slotsAhead: issue.start?.state === 'wip' ? yield* runsAbove.slotsAhead(issue) : 0,
          resume: resumeOf(run),
          waitsOn: yield* runsAbove.waitsOn(issue, run, viewer, board),
        });
      });

    return {
      lookups,
      card,
      search: (who, board, words) =>
        Effect.gen(function* search() {
          const found = yield* access.boardFor(who, board, 'viewer');
          return { ids: yield* issues.search(found.id, words) };
        }),
      archived: (who, board) =>
        Effect.gen(function* archived() {
          return { issues: yield* issues.archivedOf(yield* access.boardFor(who, board, 'viewer')) };
        }),
      issue: (who, ref) =>
        Effect.gen(function* issue() {
          const { issue: found, board } = yield* issues.issueFor(who, ref, 'read');
          return {
            issue: {
              ...(yield* card(found, board, who.email)),
              body: found.body,
              subscribed: yield* issues.subscribed(found.id, who.email),
            },
            comments: yield* commentsAbove.commentsOf(found.id, `person:${who.email}`),
            history: yield* issues.historyOf(found.id),
            relations: yield* issues.relationsOf(found.id),
            parentRef:
              found.parent || found.linearParent ? yield* issues.refView(found.parent, found.linearParent) : null,
            links: yield* issues.linkViews(found.id),
            children: yield* issues.childrenOf(found.id),
            mentions: yield* mentionsAbove.mentionsOf(found.id),
            jobs: yield* Effect.orDie(jobs.ofIssue(found.id)),
          };
        }),
      acted: (who, message, issue) =>
        Effect.gen(function* acted() {
          if (!issue) return { message, issue: null };
          const fresh = yield* issues.get(issue.id);
          const board = yield* access.need(who, fresh, 'read');
          return { message, issue: yield* card(fresh, board, who.email) };
        }),
    } satisfies IssuesReadService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(IssuesService.layer),
    Layer.provide(BoardsAccessService.layer),
    Layer.provide(BoardsService.layer),
  );
}
