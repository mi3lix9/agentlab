// The issues as the rest of the service reads them: one by its id or identifier, what it holds (links, relations,
// followers, history), how it is named and numbered and where it sits in its status, and what Linear's sync keeps of
// it. Who may do what with it is the board's (boards' access service); its changes are edit.service.ts.
import { actorKey, identifierOf, isClosedType, type Actor, type MoveCause } from '@agentlab/core/docket-model';
import { hubUrls } from '@agentlab/platform/cluster';
import type { SQL } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import { DocketJobs } from '@/core/docket-jobs.ts';
import {
  BoardsAccessService,
  BoardsService,
  type BoardForbidden,
  type BoardNotFound,
  type BoardRow,
  type StatusRow,
  type Who,
} from '@/features/boards/index.ts';
import { IssuesCompanionsService } from './companions.service.ts';
import { PeopleService } from '@/features/people/index.ts';
import type { LinearRef } from './schema.ts';
import { IssueNotFound } from './errors.ts';
import {
  IssuesRepository,
  type HistoryRow,
  type LinkEntryRow,
  type NewHistory,
  type NewLinkEntry,
  type NewRelation,
  type RelationRow,
} from './repository.ts';
import { briefOf } from './utils/brief.ts';
import { keyOf, splitKey } from './utils/history.ts';
import { identifier } from './utils/identifier.ts';
import type { IssueLink, Push } from './utils/linear.ts';
import { INVERSE, liveRelation } from './utils/relations.ts';
import type {
  ArchivedView,
  CountedIssue,
  IssueRow,
  IssueValues,
  LinkRow,
  LinkView,
  RefView,
  RelationView,
} from './utils/types.ts';

type Brief = ReturnType<typeof briefOf>;

export class IssuesService extends Context.Service<
  IssuesService,
  {
    // by its id, or by its identifier (ENG-12) as a synced one, a numbered one or one that moved boards
    readonly find: (ref: string) => Effect.Effect<IssueRow | undefined>;
    // by its id; no such issue is a refusal
    readonly get: (id: string) => Effect.Effect<IssueRow, IssueNotFound>;
    readonly byId: (id: string) => Effect.Effect<IssueRow | undefined>;
    // the issues a condition holds for, in the order they were made
    readonly where: (condition?: SQL) => Effect.Effect<IssueRow[]>;
    readonly ofLinear: (board: string, linearId: string) => Effect.Effect<IssueRow | undefined>;
    // the issue a part of a split run was made as
    readonly byPart: (part: string) => Effect.Effect<IssueRow | undefined>;
    // the board's issues that are not archived, in the order they were made; those in these statuses
    readonly live: (board: string) => Effect.Effect<IssueRow[]>;
    // the live ones as the board list counts them
    readonly counted: (board: string) => Effect.Effect<CountedIssue[]>;
    readonly liveIn: (board: string, statuses: string[]) => Effect.Effect<IssueRow[]>;
    // all the board's issues, archived or not, in the order they were made
    readonly inBoard: (board: string) => Effect.Effect<IssueRow[]>;
    // the ids of all the board's issues, archived or not
    readonly ofBoard: (board: string) => Effect.Effect<string[]>;
    // the relations of the board's issues, gone with the board
    readonly dropRelations: (board: string) => Effect.Effect<void>;
    // how many issues the board holds, archived or not
    readonly count: (board: string) => Effect.Effect<number>;
    // whether the agent has an issue on the board that is not archived
    readonly hasOpenFor: (board: string, agent: string) => Effect.Effect<boolean>;
    readonly insert: (row: IssueRow) => Effect.Effect<void>;
    readonly save: (id: string, values: IssueValues) => Effect.Effect<void>;
    // the board's live issues whose description or comments hold the words (titles and keys the page matches itself)
    readonly search: (board: string, words: string) => Effect.Effect<string[]>;
    readonly linksOf: (issues: string[]) => Effect.Effect<Map<string, LinkRow[]>>;
    readonly subscribed: (issue: string, email: string) => Effect.Effect<boolean>;
    readonly statusesUnder: (parents: string[]) => Effect.Effect<{ parent: string; status: string }[]>;
    readonly childrenOf: (issue: string) => Effect.Effect<string[]>;
    readonly addHistory: (entry: NewHistory) => Effect.Effect<void>;
    readonly history: (issue: string, limit: number) => Effect.Effect<HistoryRow[]>;
    readonly hasHistoryFrom: (linearId: string) => Effect.Effect<boolean>;
    readonly peers: (
      board: string,
      status: string,
    ) => Effect.Effect<{ id: string; position: number; created: number }[]>;
    readonly setPosition: (id: string, position: number) => Effect.Effect<void>;
    // An issue `who` may see (read) or change (work); one they may not know of is "No such issue." either way.
    readonly issueFor: (
      who: Who,
      ref: string,
      needed: 'read' | 'work',
    ) => Effect.Effect<{ issue: IssueRow; board: BoardRow }, IssueNotFound | BoardNotFound | BoardForbidden>;
    // `cause`: a move's, who or what moved it
    readonly log: (
      issue: string,
      kind: string,
      by: Actor | string,
      from?: string,
      to?: string,
      detail?: string,
      opts?: { cause?: '' | MoveCause },
    ) => Effect.Effect<void>;
    // how an actor key reads to people: a person's name, an agent's id, "Helper (sara's companion)"
    readonly nameOf: (key: string) => Effect.Effect<string>;
    readonly actorName: (actor: Actor) => Effect.Effect<string>;
    readonly historyOf: (
      issue: string,
      limit?: number,
    ) => Effect.Effect<{ at: number; kind: string; by: string; from: string; to: string; detail: string }[]>;
    // someone who unsubscribed stays so until they say otherwise (`force`)
    readonly subscribe: (issue: string, email: string, on?: boolean, force?: boolean) => Effect.Effect<void>;
    // the next number of a board's issues (ENG-12), taken; one a synced issue already shows as its Linear key is skipped
    readonly takeNumber: (board: string) => Effect.Effect<number>;
    // A position in `status` just before issue `before` (undefined, or not there: at the end); a gap too small to split
    // renumbers the status.
    readonly positionBefore: (
      board: string,
      status: string,
      before: string | undefined,
      skip?: string,
    ) => Effect.Effect<number>;
    // The old identifiers (ENG-12) of a board's issues keep leading to them.
    readonly keepKeys: (board: string, oldKey: string) => Effect.Effect<void>;
    // An issue in a status that is not kept goes to the kept one with its role, else its type, else Backlog.
    readonly moveOrphaned: (
      board: string,
      kept: Pick<StatusRow, 'id' | 'name' | 'type' | 'role'>[],
      old: Map<string, StatusRow>,
      by: string,
    ) => Effect.Effect<void>;
    // the other end of a relation, or a parent, as people see it
    readonly refView: (id: string, ref: LinearRef | null) => Effect.Effect<RefView>;
    // both ways, as Linear shows them
    readonly relationsOf: (issue: string) => Effect.Effect<RelationView[]>;
    readonly relationsAround: (issue: string) => Effect.Effect<RelationRow[]>;
    readonly addRelation: (row: NewRelation) => Effect.Effect<void>;
    readonly saveRelation: (id: string, set: Partial<NewRelation>) => Effect.Effect<void>;
    readonly dropRelation: (id: string) => Effect.Effect<void>;
    // the issue it duplicates, by identifier ('' : none)
    readonly duplicateOf: (issue: string) => Effect.Effect<string>;
    // duplicateOf for many issues at once, by issue id (only those that duplicate one)
    readonly duplicatesOf: (issues: string[]) => Effect.Effect<Map<string, string>>;
    // an issue's links as people see them
    readonly linkViews: (issue: string) => Effect.Effect<LinkView[]>;
    // the issue's links, the removed ones too
    readonly linkEntries: (issue: string) => Effect.Effect<LinkEntryRow[]>;
    readonly addLinkEntry: (row: NewLinkEntry) => Effect.Effect<void>;
    readonly saveLinkEntry: (id: string, set: Partial<NewLinkEntry>) => Effect.Effect<void>;
    readonly dropLinkEntry: (id: string) => Effect.Effect<void>;
    // the board's archived issues, last archived first, with who archived them
    readonly archivedOf: (board: BoardRow) => Effect.Effect<ArchivedView[]>;
    // Linear's ids of the board's issues that are in Linear, and the ids of its live issues that are not
    readonly linkedIds: (board: string) => Effect.Effect<string[]>;
    readonly unlinked: (board: string) => Effect.Effect<string[]>;
    // the Linear link's values the patch holds written; the link goes when nothing is left of it
    readonly saveLink: (issue: string, patch: Partial<IssueLink>) => Effect.Effect<void>;
    // something changed here that Linear lacks: the issue is pending, and the push that reads it settles it
    readonly markPending: (issue: string) => Effect.Effect<void>;
    // a synced board's issue changed here: it goes to Linear as its own job
    readonly pushLinear: (board: BoardRow, issue: IssueRow) => Effect.Effect<void>;
    readonly revisionOf: (issue: string) => Effect.Effect<number>;
    readonly recordPush: (issue: string, field: string, push: Push) => Effect.Effect<void>;
    readonly lastPush: (issue: string, field: string) => Effect.Effect<Push | undefined>;
    // whether a change Linear shows (made at `atMs`) is no newer than the last value Docket pushed for the field
    readonly isOurs: (issue: string, field: string, atMs: number) => Effect.Effect<boolean>;
    // the issue as the agent is told it, for a run or an @mention
    readonly brief: (issue: IssueRow, board: BoardRow) => Effect.Effect<Brief>;
  }
>()('agentlab/issues/IssuesService') {
  static readonly make = Effect.gen(function* make() {
    const { now, cluster } = yield* DocketBase;
    const jobs = yield* DocketJobs;
    const people = yield* PeopleService;
    const companions = yield* IssuesCompanionsService;
    const repo = yield* IssuesRepository;
    const boards = yield* BoardsService;
    const access = yield* BoardsAccessService;

    const find = (ref: string) =>
      Effect.gen(function* find() {
        const text = ref.trim();
        const byId = yield* repo.byId(text);
        if (byId) return byId;
        const ident = identifierOf(text);
        if (!ident) return undefined;
        const synced = yield* repo.ofKey(text.toUpperCase());
        if (synced) return synced;
        const board = yield* boards.find(ident.key);
        const numbered = board ? yield* repo.numbered(board.id, ident.number) : undefined;
        if (numbered) return numbered;
        const moved = yield* repo.redirect(text.toUpperCase());
        return moved ? yield* repo.byId(moved) : undefined;
      });

    const nameOf = (key: string) =>
      Effect.gen(function* nameOf() {
        const { kind, rest } = splitKey(key);
        if (kind === 'person') return (yield* people.person(rest))?.name ?? rest;
        if (kind === 'agent') {
          const [agent = '', companion] = rest.split('/');
          if (!companion) return agent;
          return companions.companionsOf([agent]).find((h) => h.handle === companion)?.name ?? companion;
        }
        if (kind === 'linear') return rest; // someone in Linear, by name (or email)
        return key === 'linear' ? 'Linear' : key;
      });

    const refView = (id: string, ref: LinearRef | null) =>
      Effect.gen(function* refView(): Effect.fn.Return<RefView> {
        const other = id ? yield* repo.byId(id) : undefined;
        if (other) {
          const board = yield* boards.byId(other.board);
          const status = yield* boards.status(other.board, other.status);
          return {
            issue: other.id,
            identifier: board ? identifier(board, other) : other.id,
            title: other.title,
            state: status?.name ?? '',
            closed: isClosedType(status?.type),
            url: other.linearUrl,
          };
        }
        return {
          issue: '',
          identifier: ref?.identifier ?? '',
          title: ref?.title ?? '',
          state: ref?.state ?? '',
          closed: ['completed', 'canceled', 'duplicate'].includes(ref?.type ?? ''),
          url: ref?.url ?? '',
        };
      });

    const markPending = (issue: string) => repo.saveLink(issue, { linearSync: { state: 'pending', note: '' } });

    const duplicatesOf = (ids: string[]) =>
      Effect.gen(function* duplicatesOf() {
        const out = new Map<string, string>();
        const rows = (yield* repo.duplicatesFrom(ids)).filter(liveRelation);
        for (const r of rows) {
          if (!out.has(r.issue)) out.set(r.issue, (yield* refView(r.to, r.ref)).identifier);
        }
        return out;
      });

    const log = (
      issue: string,
      kind: string,
      by: Actor | string,
      from = '',
      to = '',
      detail = '',
      opts: { cause?: '' | MoveCause } = {},
    ) =>
      repo.addHistory({
        issue,
        at: now(),
        kind,
        by: keyOf(by),
        from: from.slice(0, 200),
        to: to.slice(0, 200),
        detail: detail.slice(0, 2000),
        cause: opts.cause ?? '',
      });

    const positionBefore = (
      board: string,
      status: string,
      before: string | undefined,
      skip = '',
    ): Effect.Effect<number> =>
      Effect.gen(function* placing() {
        const list = (yield* repo.peers(board, status))
          .filter((i) => i.id !== skip)
          .sort((a, b) => a.position - b.position || a.created - b.created);
        const at = before === undefined ? -1 : list.findIndex((i) => i.id === before);
        if (at < 0) return list.length ? (list.at(-1)?.position ?? 0) + 1 : 1;
        const hi = list[at]?.position ?? 0;
        const lo = at > 0 ? (list[at - 1]?.position ?? hi - 2) : hi - 2;
        if (hi - lo < 1e-6) {
          for (const [n, i] of list.entries()) yield* repo.setPosition(i.id, n + 1);
          return yield* positionBefore(board, status, before, skip);
        }
        return (lo + hi) / 2;
      });

    return {
      find,
      get: (id) =>
        Effect.flatMap(repo.byId(id), (row) =>
          row ? Effect.succeed(row) : Effect.fail(new IssueNotFound({ message: 'No such issue.' })),
        ),
      byId: repo.byId,
      where: repo.where,
      ofLinear: repo.ofLinear,
      byPart: repo.byPart,
      live: repo.live,
      counted: repo.counted,
      inBoard: repo.inBoard,
      liveIn: repo.liveIn,
      ofBoard: repo.ofBoard,
      dropRelations: repo.dropRelations,
      count: repo.count,
      hasOpenFor: repo.hasOpenFor,
      insert: (row) => Effect.flatMap(boards.labelIds(row.board, row.labels), (ids) => repo.insert(row, ids)),
      save: (id, values) =>
        Effect.gen(function* save() {
          if (values.labels === undefined) return yield* repo.save(id, values);
          const board = values.board ?? (yield* repo.boardOf(id));
          return yield* repo.save(id, values, yield* boards.labelIds(board, values.labels));
        }),
      search: (board, words) => (words.trim() ? repo.search(board, words.trim()) : Effect.succeed([])),
      linksOf: repo.linksOf,
      subscribed: repo.subscribed,
      statusesUnder: repo.statusesUnder,
      childrenOf: repo.childrenOf,
      addHistory: repo.addHistory,
      history: repo.history,
      hasHistoryFrom: repo.hasHistoryFrom,
      peers: repo.peers,
      setPosition: repo.setPosition,
      issueFor: (who, ref, needed) =>
        Effect.gen(function* issueFor() {
          const issue = yield* find(ref);
          if (!issue || issue.archived) return yield* new IssueNotFound({ message: 'No such issue.' });
          return { issue, board: yield* access.need(who, issue, needed) };
        }),
      log,
      nameOf,
      actorName: (actor) => nameOf(actorKey(actor)),
      historyOf: (issue, limit = 300) =>
        Effect.gen(function* historyOf() {
          const out = [];
          for (const h of yield* repo.history(issue, limit)) {
            out.push({ at: h.at, kind: h.kind, by: yield* nameOf(h.by), from: h.from, to: h.to, detail: h.detail });
          }
          return out;
        }),
      subscribe: (issue, email, on = true, force = false) =>
        Effect.gen(function* subscribe() {
          if (!force && (yield* repo.hasSubscription(issue, email))) return;
          yield* repo.setSubscription(issue, email, on);
        }),
      takeNumber: (board) =>
        Effect.gen(function* takeNumber() {
          const row = yield* boards.nextNumber(board);
          let n = row?.n ?? 1;
          while (yield* repo.hasKey(board, `${row?.key ?? ''}-${n}`)) n++;
          yield* boards.setNextNumber(board, n + 1);
          return n;
        }),
      positionBefore,
      keepKeys: (board, oldKey) =>
        Effect.gen(function* keepKeys() {
          for (const issue of yield* repo.numbers(board)) yield* repo.keepKey(`${oldKey}-${issue.number}`, issue.id);
        }),
      moveOrphaned: (board, kept, old, by) =>
        Effect.gen(function* moveOrphaned() {
          for (const issue of yield* repo.outside(
            board,
            kept.map((s) => s.id),
          )) {
            const gone = old.get(issue.status);
            const to =
              kept.find((s) => gone?.role && s.role === gone.role) ??
              kept.find((s) => s.type === gone?.type) ??
              kept.find((s) => s.role === 'backlog');
            if (!to) continue;
            yield* repo.save(issue.id, { status: to.id, entered: now() });
            yield* log(issue.id, 'moved', by, gone?.name ?? issue.status, to.name, 'its status was removed', {
              cause: 'board',
            });
          }
        }),
      refView,
      relationsOf: (issue) =>
        Effect.gen(function* relationsOf() {
          const out: RelationView[] = [];
          for (const r of (yield* repo.relationsFrom(issue)).filter(liveRelation)) {
            out.push({ id: r.id, type: r.type, ...(yield* refView(r.to, r.ref)) });
          }
          for (const r of (yield* repo.relationsTo(issue)).filter(liveRelation)) {
            out.push({ id: r.id, type: INVERSE[r.type], ...(yield* refView(r.issue, r.ref)) });
          }
          return out;
        }),
      relationsAround: repo.relationsAround,
      addRelation: repo.addRelation,
      saveRelation: repo.saveRelation,
      dropRelation: repo.dropRelation,
      duplicateOf: (issue) => Effect.map(duplicatesOf([issue]), (found) => found.get(issue) ?? ''),
      duplicatesOf,
      linkViews: (issue) =>
        Effect.gen(function* linkViews() {
          const out: LinkView[] = [];
          for (const l of (yield* repo.linksOf([issue])).get(issue) ?? []) {
            out.push({
              id: l.id,
              url: l.url,
              title: l.title,
              pr: l.pr,
              by: yield* nameOf(l.by),
              at: l.at,
              linear: l.linearId !== '',
            });
          }
          return out;
        }),
      linkEntries: repo.linkEntries,
      addLinkEntry: repo.addLinkEntry,
      saveLinkEntry: repo.saveLinkEntry,
      dropLinkEntry: repo.dropLinkEntry,
      archivedOf: (board) =>
        Effect.gen(function* archivedOf() {
          const out: ArchivedView[] = [];
          for (const i of yield* repo.archived(board.id)) {
            const last = (yield* repo.lastArchive(i.id)) ?? { by: '', at: 0 };
            out.push({
              id: i.id,
              identifier: identifier(board, i),
              title: i.title,
              at: last.at || i.updated,
              by: last.by ? yield* nameOf(last.by) : '',
              linear: last.by === 'linear',
            });
          }
          return out.sort((a, b) => b.at - a.at);
        }),
      linkedIds: repo.linkedIds,
      unlinked: repo.unlinked,
      saveLink: repo.saveLink,
      markPending,
      pushLinear: (board, issue) =>
        Effect.gen(function* pushLinear() {
          if (!board.linear.on || !board.linear.team) return;
          yield* markPending(issue.id);
          yield* Effect.orDie(jobs.linearPush(board.id, issue.id));
        }),
      revisionOf: repo.revisionOf,
      recordPush: repo.recordPush,
      lastPush: repo.lastPush,
      isOurs: (issue, field, atMs) =>
        Effect.map(repo.lastPush(issue, field), (last) => last !== undefined && last.remoteUpdatedMs >= atMs),
      brief: (issue, board) =>
        Effect.sync(() => briefOf(issue, board, `${hubUrls(cluster()).url}/docket/${identifier(board, issue)}`)),
    } satisfies IssuesService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(IssuesRepository.layer),
    Layer.provide(BoardsAccessService.layer),
    Layer.provide(BoardsService.layer),
  );
}
