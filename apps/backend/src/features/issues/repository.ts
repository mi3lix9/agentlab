// The issues' rows: an issue whole (its labels, cycle, milestone and Linear link joined in), its relations, links,
// followers and history, where it sits in its status, and the Linear ledger. Reads and writes of those tables, no rules.
import { unwatch, watch } from '@agentlab/platform/changes';
import type { Database as Sqlite } from 'bun:sqlite';
import { and, count, desc, eq, inArray, isNotNull, isNull, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database, MIGRATIONS, type Hooks } from '@/core/database.ts';
import { WATCHES } from '@/core/utils/feed.ts';
import { newId } from '@/core/utils/ids.ts';
import { labels } from '@/features/boards/index.ts';
import {
  cycles,
  history,
  issueLabels,
  issueLinear,
  issues,
  links,
  linearPushes,
  milestones,
  redirects,
  relations,
  subscribers,
  type Cycle,
} from './schema.ts';
import { emptyLink, KEPT_PUSHES, linkColumns, linkOf, nextRev, type IssueLink, type Push } from './utils/linear.ts';
import { byName, columnsOf, issueOf, linkValues } from './utils/rows.ts';
import { COMMENTS_OF, searchMatch, SEARCH_TRIGGERS } from './utils/search.ts';
import type { CountedIssue, IssueColumns, IssueRow, IssueValues, LinkRow, Milestone } from './utils/types.ts';

export type HistoryRow = typeof history.$inferSelect;
export type NewHistory = typeof history.$inferInsert;
export type RelationRow = typeof relations.$inferSelect;
export type NewRelation = typeof relations.$inferInsert;
export type LinkEntryRow = typeof links.$inferSelect;
export type NewLinkEntry = typeof links.$inferInsert;

const CHUNK = 5000; // ids per query, well under SQLite's limit on variables

export class IssuesRepository extends Context.Service<
  IssuesRepository,
  {
    readonly byId: (id: string) => Effect.Effect<IssueRow | undefined>;
    // the issues the condition holds for (all of them: none given), in the order they were made
    readonly where: (condition?: SQL) => Effect.Effect<IssueRow[]>;
    readonly ofLinear: (board: string, linearId: string) => Effect.Effect<IssueRow | undefined>;
    // Linear's identifier (ENG-12) as the issue it is, a live one before an archived one
    readonly ofKey: (key: string) => Effect.Effect<IssueRow | undefined>;
    readonly numbered: (board: string, number: number) => Effect.Effect<IssueRow | undefined>;
    // the issue a part of a split run was made as
    readonly byPart: (part: string) => Effect.Effect<IssueRow | undefined>;
    // the board's issues that are not archived, in the order they were made; those in these statuses
    readonly live: (board: string) => Effect.Effect<IssueRow[]>;
    // the live ones as the board list counts them
    readonly counted: (board: string) => Effect.Effect<CountedIssue[]>;
    readonly liveIn: (board: string, statuses: string[]) => Effect.Effect<IssueRow[]>;
    // all the board's issues, archived or not, in the order they were made
    readonly inBoard: (board: string) => Effect.Effect<IssueRow[]>;
    // the board's issues these agents are assigned (archived or not)
    readonly assignedTo: (board: string, agents: string[]) => Effect.Effect<IssueRow[]>;
    // the ids of all the board's issues, archived or not
    readonly ofBoard: (board: string) => Effect.Effect<string[]>;
    // the board an issue is on ('' : no such issue)
    readonly boardOf: (id: string) => Effect.Effect<string>;
    // the issue an issue is under ('' : none)
    readonly parentOf: (id: string) => Effect.Effect<string>;
    // the relations of the board's issues, gone with the board
    readonly dropRelations: (board: string) => Effect.Effect<void>;
    // how many issues the board holds, archived or not
    readonly count: (board: string) => Effect.Effect<number>;
    // whether the agent has an issue on the board that is not archived
    readonly hasOpenFor: (board: string, agent: string) => Effect.Effect<boolean>;
    // whether one of the board's issues shows as Linear's key
    readonly hasKey: (board: string, key: string) => Effect.Effect<boolean>;
    // the issue a key it had on a board it was moved from leads to
    readonly redirect: (key: string) => Effect.Effect<string | undefined>;
    readonly keepKey: (key: string, issue: string) => Effect.Effect<void>;
    // the board's issues by their numbers
    readonly numbers: (board: string) => Effect.Effect<{ id: string; number: number }[]>;
    // the sub-issues of an issue (archived or not) that are not among those moving with it leave it
    readonly leaveBehind: (parent: string, moving: string[]) => Effect.Effect<void>;
    // the board's issues in a status that is not one of these
    readonly outside: (board: string, kept: string[]) => Effect.Effect<{ id: string; status: string }[]>;
    // a new issue, its labels the board's labels of these ids
    readonly insert: (row: IssueRow, labelIds: string[]) => Effect.Effect<void>;
    // its values changed (labelIds: its labels' ids when the values hold labels)
    readonly save: (id: string, values: IssueValues, labelIds?: string[]) => Effect.Effect<void>;
    // the board's live issues whose title, description or comments hold the words
    readonly search: (board: string, words: string) => Effect.Effect<string[]>;
    readonly linksOf: (issues: string[]) => Effect.Effect<Map<string, LinkRow[]>>;
    readonly subscribed: (issue: string, email: string) => Effect.Effect<boolean>;
    // whether the person ever followed or unfollowed it
    readonly hasSubscription: (issue: string, email: string) => Effect.Effect<boolean>;
    readonly setSubscription: (issue: string, email: string, on: boolean) => Effect.Effect<void>;
    // the not archived issues under these, by parent: their statuses
    readonly statusesUnder: (parents: string[]) => Effect.Effect<{ parent: string; status: string }[]>;
    // its not archived sub-issues, by number
    readonly childrenOf: (issue: string) => Effect.Effect<string[]>;
    readonly addHistory: (entry: NewHistory) => Effect.Effect<void>;
    readonly history: (issue: string, limit: number) => Effect.Effect<HistoryRow[]>;
    // who archived it last and when
    readonly lastArchive: (issue: string) => Effect.Effect<{ by: string; at: number } | undefined>;
    readonly hasHistoryFrom: (linearId: string) => Effect.Effect<boolean>;
    // the board's archived issues
    readonly archived: (
      board: string,
    ) => Effect.Effect<{ id: string; number: number; title: string; updated: number; linearKey: string | null }[]>;
    // the issues in a status of a board that are not archived, with where they sit
    readonly peers: (
      board: string,
      status: string,
    ) => Effect.Effect<{ id: string; position: number; created: number }[]>;
    readonly setPosition: (id: string, position: number) => Effect.Effect<void>;
    readonly relation: (id: string) => Effect.Effect<RelationRow | undefined>;
    // the relations from an issue, to it, and both
    readonly relationsFrom: (issue: string) => Effect.Effect<RelationRow[]>;
    readonly relationsTo: (issue: string) => Effect.Effect<RelationRow[]>;
    readonly relationsAround: (issue: string) => Effect.Effect<RelationRow[]>;
    // the duplicate relations from these issues
    readonly duplicatesFrom: (issues: string[]) => Effect.Effect<RelationRow[]>;
    // the relation `src` has to `to` as it stands (a related one either way round)
    readonly known: (src: string, type: RelationRow['type'], to: string) => Effect.Effect<RelationRow | undefined>;
    readonly addRelation: (row: NewRelation) => Effect.Effect<void>;
    readonly saveRelation: (id: string, set: Partial<NewRelation>) => Effect.Effect<void>;
    readonly dropRelation: (id: string) => Effect.Effect<void>;
    readonly linkEntry: (id: string) => Effect.Effect<LinkEntryRow | undefined>;
    // the issue's links, the removed ones too
    readonly linkEntries: (issue: string) => Effect.Effect<LinkEntryRow[]>;
    readonly addLinkEntry: (row: NewLinkEntry) => Effect.Effect<void>;
    readonly saveLinkEntry: (id: string, set: Partial<NewLinkEntry>) => Effect.Effect<void>;
    readonly dropLinkEntry: (id: string) => Effect.Effect<void>;
    // Linear's ids of the board's issues that are in Linear, and the ids of its live issues that are not
    readonly linkedIds: (board: string) => Effect.Effect<string[]>;
    readonly unlinked: (board: string) => Effect.Effect<string[]>;
    // the Linear link's values the patch holds written; the row goes when nothing is left of the link
    readonly saveLink: (issue: string, patch: Partial<IssueLink>) => Effect.Effect<void>;
    readonly revisionOf: (issue: string) => Effect.Effect<number>;
    readonly recordPush: (issue: string, field: string, push: Push) => Effect.Effect<void>;
    readonly lastPush: (issue: string, field: string) => Effect.Effect<Push | undefined>;
  }
>()('agentlab/issues/IssuesRepository') {
  static readonly make = Effect.gen(function* make() {
    const db = yield* Database;

    // The issues' labels' names, by issue.
    const labelNames = (ids: string[]): Map<string, string[]> => {
      const out = new Map<string, string[]>();
      for (let n = 0; n < ids.length; n += CHUNK) {
        const rows = db
          .select({ issue: issueLabels.issue, name: labels.name })
          .from(issueLabels)
          .innerJoin(labels, eq(labels.id, issueLabels.label))
          .where(inArray(issueLabels.issue, ids.slice(n, n + CHUNK)))
          .all();
        for (const r of rows) out.set(r.issue, [...(out.get(r.issue) ?? []), r.name]);
      }
      for (const list of out.values()) list.sort(byName);
      return out;
    };

    const issuesWhere = (where?: SQL): IssueRow[] => {
      const rows = db
        .select({ issue: issues, cycle: cycles, milestone: milestones, link: issueLinear })
        .from(issues)
        .leftJoin(cycles, eq(cycles.id, issues.cycle))
        .leftJoin(milestones, eq(milestones.id, issues.milestone))
        .leftJoin(issueLinear, eq(issueLinear.issue, issues.id))
        .where(where)
        .orderBy(sql`"issues".rowid`) // as made, whichever index the query uses
        .all();
      const names = labelNames(rows.map((r) => r.issue.id));
      return rows.map((r) => issueOf(r, names.get(r.issue.id) ?? []));
    };

    // Linear's cycle on the board: kept once by Linear's id, its number, name and dates as Linear last had them.
    const cycleId = (board: string, cycle: Cycle | null): string | null => {
      if (!cycle) return null;
      const values = {
        number: cycle.number,
        name: cycle.name,
        startsMs: Date.parse(cycle.starts) || 0,
        endsMs: Date.parse(cycle.ends) || 0,
      };
      const row = db
        .insert(cycles)
        .values({ id: newId(), board, linearId: cycle.id, ...values })
        .onConflictDoUpdate({ target: [cycles.board, cycles.linearId], set: values })
        .returning({ id: cycles.id })
        .get();
      return row.id;
    };

    const milestoneId = (board: string, milestone: Milestone | null): string | null => {
      if (!milestone) return null;
      const row = db
        .insert(milestones)
        .values({ id: newId(), board, linearId: milestone.id, name: milestone.name })
        .onConflictDoUpdate({ target: [milestones.board, milestones.linearId], set: { name: milestone.name } })
        .returning({ id: milestones.id })
        .get();
      return row.id;
    };

    const saveLabels = (issue: string, ids: string[]): void => {
      db.delete(issueLabels)
        .where(and(eq(issueLabels.issue, issue), notInArray(issueLabels.label, ids)))
        .run();
      for (const label of ids) db.insert(issueLabels).values({ issue, label }).onConflictDoNothing().run();
    };

    const saveLink = (issue: string, patch: Partial<IssueLink>): void => {
      const row = db.select().from(issueLinear).where(eq(issueLinear.issue, issue)).get();
      const next = { ...linkOf(row), ...patch };
      if (emptyLink(next)) {
        db.delete(issueLinear).where(eq(issueLinear.issue, issue)).run();
        return;
      }
      const kept = row?.rev ?? 0;
      // a sync set to pending is a change waiting to go: the revision grows, so a push in flight cannot settle it
      const values = linkColumns(next, patch.linearSync?.state === 'pending' ? nextRev(kept) : kept);
      db.insert(issueLinear)
        .values({ issue, ...values })
        .onConflictDoUpdate({ target: issueLinear.issue, set: values })
        .run();
    };

    const subscription = (issue: string, email: string) =>
      db
        .select()
        .from(subscribers)
        .where(and(eq(subscribers.issue, issue), eq(subscribers.email, email)))
        .get();

    return {
      byId: (id) => Effect.sync(() => issuesWhere(eq(issues.id, id))[0]),
      where: (condition) => Effect.sync(() => issuesWhere(condition)),
      ofLinear: (board, linearId) =>
        Effect.sync(() => issuesWhere(and(eq(issues.board, board), eq(issueLinear.linearId, linearId)))[0]),
      ofKey: (key) =>
        Effect.sync(
          () => issuesWhere(eq(issueLinear.linearKey, key)).sort((a, b) => Number(a.archived) - Number(b.archived))[0],
        ),
      numbered: (board, number) =>
        Effect.sync(() => issuesWhere(and(eq(issues.board, board), eq(issues.number, number)))[0]),
      byPart: (part) => Effect.sync(() => issuesWhere(eq(issues.part, part))[0]),
      live: (board) => Effect.sync(() => issuesWhere(and(eq(issues.board, board), eq(issues.archived, false)))),
      counted: (board) =>
        Effect.sync(() =>
          db
            .select({ id: issues.id, board: issues.board, status: issues.status, start: issues.startState })
            .from(issues)
            .where(and(eq(issues.board, board), eq(issues.archived, false)))
            .all()
            .map(({ start, ...i }) => ({ ...i, asks: start === 'ask' })),
        ),
      inBoard: (board) => Effect.sync(() => issuesWhere(eq(issues.board, board))),
      liveIn: (board, statuses) =>
        Effect.sync(() =>
          issuesWhere(and(eq(issues.board, board), eq(issues.archived, false), inArray(issues.status, statuses))),
        ),
      assignedTo: (board, agents) =>
        Effect.sync(() => issuesWhere(and(eq(issues.board, board), inArray(issues.assigneeAgent, agents)))),
      ofBoard: (board) =>
        Effect.sync(() =>
          db
            .select({ id: issues.id })
            .from(issues)
            .where(eq(issues.board, board))
            .all()
            .map((i) => i.id),
        ),
      boardOf: (id) =>
        Effect.sync(() => db.select({ board: issues.board }).from(issues).where(eq(issues.id, id)).get()?.board ?? ''),
      parentOf: (id) =>
        Effect.sync(
          () => db.select({ parent: issues.parent }).from(issues).where(eq(issues.id, id)).get()?.parent ?? '',
        ),
      dropRelations: (board) =>
        Effect.sync(() => {
          const ofBoard = db.select({ id: issues.id }).from(issues).where(eq(issues.board, board));
          db.delete(relations)
            .where(or(inArray(relations.issue, ofBoard), inArray(relations.to, ofBoard)))
            .run();
        }),
      count: (board) =>
        Effect.sync(() => db.select({ n: count() }).from(issues).where(eq(issues.board, board)).get()?.n ?? 0),
      hasOpenFor: (board, agent) =>
        Effect.sync(
          () =>
            db
              .select({ id: issues.id })
              .from(issues)
              .where(and(eq(issues.assigneeAgent, agent), eq(issues.board, board), eq(issues.archived, false)))
              .get() !== undefined,
        ),
      hasKey: (board, key) =>
        Effect.sync(
          () =>
            db
              .select({ id: issues.id })
              .from(issues)
              .innerJoin(issueLinear, eq(issueLinear.issue, issues.id))
              .where(and(eq(issues.board, board), eq(issueLinear.linearKey, key)))
              .get() !== undefined,
        ),
      redirect: (key) => Effect.sync(() => db.select().from(redirects).where(eq(redirects.key, key)).get()?.issue),
      keepKey: (key, issue) =>
        Effect.sync(() => {
          db.insert(redirects)
            .values({ key, issue })
            .onConflictDoUpdate({ target: redirects.key, set: { issue } })
            .run();
        }),
      numbers: (board) =>
        Effect.sync(() =>
          db.select({ id: issues.id, number: issues.number }).from(issues).where(eq(issues.board, board)).all(),
        ),
      leaveBehind: (parent, moving) =>
        Effect.sync(() => {
          for (const kid of db.select({ id: issues.id }).from(issues).where(eq(issues.parent, parent)).all()) {
            if (!moving.includes(kid.id)) db.update(issues).set({ parent: null }).where(eq(issues.id, kid.id)).run();
          }
        }),
      outside: (board, kept) =>
        Effect.sync(() =>
          db
            .select({ id: issues.id, status: issues.status })
            .from(issues)
            .where(and(eq(issues.board, board), notInArray(issues.status, kept)))
            .all(),
        ),
      insert: (row, labelIds) =>
        Effect.sync(() => {
          const { id, board } = row;
          db.insert(issues)
            .values({
              ...columnsOf(row),
              id,
              board,
              number: row.number,
              title: row.title,
              status: row.status,
              position: row.position,
              creator: row.creator,
              created: row.created,
              updated: row.updated,
              entered: row.entered,
              cycle: cycleId(board, row.cycle),
              milestone: milestoneId(board, row.milestone),
            })
            .run();
          saveLabels(id, labelIds);
          saveLink(id, linkValues(row));
        }),
      save: (id, values, labelIds) =>
        Effect.sync(() => {
          const set: Partial<IssueColumns> = columnsOf(values);
          const board = (): string =>
            values.board ?? db.select({ board: issues.board }).from(issues).where(eq(issues.id, id)).get()?.board ?? '';
          if (values.cycle !== undefined) set.cycle = cycleId(board(), values.cycle);
          if (values.milestone !== undefined) set.milestone = milestoneId(board(), values.milestone);
          if (Object.keys(set).length) db.update(issues).set(set).where(eq(issues.id, id)).run();
          if (labelIds !== undefined) saveLabels(id, labelIds);
          const link = linkValues(values);
          if (Object.keys(link).length) saveLink(id, link);
        }),
      search: (board, words) =>
        Effect.sync(() =>
          db
            .select({ id: issues.id })
            .from(issues)
            .where(and(eq(issues.board, board), eq(issues.archived, false), searchMatch(words)))
            .limit(500)
            .all()
            .map((r) => r.id),
        ),
      linksOf: (ids) =>
        Effect.sync(() => {
          const out = new Map<string, LinkRow[]>();
          const rows = db
            .select()
            .from(links)
            .where(and(inArray(links.issue, ids), eq(links.gone, false)))
            .all()
            .sort((a, b) => b.at - a.at);
          for (const l of rows) out.set(l.issue, [...(out.get(l.issue) ?? []), l]);
          return out;
        }),
      subscribed: (issue, email) => Effect.sync(() => subscription(issue, email)?.on ?? false),
      hasSubscription: (issue, email) => Effect.sync(() => subscription(issue, email) !== undefined),
      setSubscription: (issue, email, on) =>
        Effect.sync(() => {
          db.insert(subscribers)
            .values({ issue, email, on })
            .onConflictDoUpdate({ target: [subscribers.issue, subscribers.email], set: { on } })
            .run();
        }),
      statusesUnder: (parents) =>
        Effect.sync(() =>
          db
            .select({ parent: issues.parent, status: issues.status })
            .from(issues)
            .where(and(inArray(issues.parent, parents), eq(issues.archived, false)))
            .all()
            .flatMap((k) => (k.parent ? [{ parent: k.parent, status: k.status }] : [])),
        ),
      childrenOf: (issue) =>
        Effect.sync(() =>
          db
            .select({ id: issues.id, number: issues.number })
            .from(issues)
            .where(and(eq(issues.parent, issue), eq(issues.archived, false)))
            .all()
            .sort((a, b) => a.number - b.number)
            .map((k) => k.id),
        ),
      addHistory: (entry) =>
        Effect.sync(() => {
          db.insert(history).values(entry).run();
        }),
      history: (issue, limit) =>
        Effect.sync(() =>
          db
            .select()
            .from(history)
            .where(eq(history.issue, issue))
            .orderBy(desc(history.at), desc(history.id))
            .limit(limit)
            .all(),
        ),
      lastArchive: (issue) =>
        Effect.sync(() =>
          db
            .select({ by: history.by, at: history.at })
            .from(history)
            .where(and(eq(history.issue, issue), eq(history.kind, 'archived')))
            .orderBy(desc(history.at), desc(history.id))
            .get(),
        ),
      hasHistoryFrom: (linearId) =>
        Effect.sync(
          () => db.select({ id: history.id }).from(history).where(eq(history.linearId, linearId)).get() !== undefined,
        ),
      archived: (board) =>
        Effect.sync(() =>
          db
            .select({
              id: issues.id,
              number: issues.number,
              title: issues.title,
              updated: issues.updated,
              linearKey: issueLinear.linearKey,
            })
            .from(issues)
            .leftJoin(issueLinear, eq(issueLinear.issue, issues.id))
            .where(and(eq(issues.board, board), eq(issues.archived, true)))
            .all(),
        ),
      peers: (board, status) =>
        Effect.sync(() =>
          db
            .select({ id: issues.id, position: issues.position, created: issues.created })
            .from(issues)
            .where(and(eq(issues.board, board), eq(issues.status, status), eq(issues.archived, false)))
            .all(),
        ),
      setPosition: (id, position) =>
        Effect.sync(() => {
          db.update(issues).set({ position }).where(eq(issues.id, id)).run();
        }),
      relation: (id) => Effect.sync(() => db.select().from(relations).where(eq(relations.id, id)).get()),
      relationsFrom: (issue) => Effect.sync(() => db.select().from(relations).where(eq(relations.issue, issue)).all()),
      relationsTo: (issue) => Effect.sync(() => db.select().from(relations).where(eq(relations.to, issue)).all()),
      relationsAround: (issue) =>
        Effect.sync(() =>
          db
            .select()
            .from(relations)
            .where(or(eq(relations.issue, issue), eq(relations.to, issue)))
            .all(),
        ),
      duplicatesFrom: (ids) =>
        Effect.sync(() =>
          db
            .select()
            .from(relations)
            .where(and(inArray(relations.issue, ids), eq(relations.type, 'duplicate')))
            .all(),
        ),
      known: (src, type, to) =>
        Effect.sync(() =>
          db
            .select()
            .from(relations)
            .where(
              and(
                eq(relations.gone, false),
                or(
                  and(eq(relations.issue, src), eq(relations.type, type), eq(relations.to, to)),
                  type === 'related'
                    ? and(eq(relations.issue, to), eq(relations.type, 'related'), eq(relations.to, src))
                    : undefined,
                ),
              ),
            )
            .get(),
        ),
      addRelation: (row) =>
        Effect.sync(() => {
          db.insert(relations).values(row).run();
        }),
      saveRelation: (id, set) =>
        Effect.sync(() => {
          db.update(relations).set(set).where(eq(relations.id, id)).run();
        }),
      dropRelation: (id) =>
        Effect.sync(() => {
          db.delete(relations).where(eq(relations.id, id)).run();
        }),
      linkEntry: (id) => Effect.sync(() => db.select().from(links).where(eq(links.id, id)).get()),
      linkEntries: (issue) => Effect.sync(() => db.select().from(links).where(eq(links.issue, issue)).all()),
      addLinkEntry: (row) =>
        Effect.sync(() => {
          db.insert(links).values(row).run();
        }),
      saveLinkEntry: (id, set) =>
        Effect.sync(() => {
          db.update(links).set(set).where(eq(links.id, id)).run();
        }),
      dropLinkEntry: (id) =>
        Effect.sync(() => {
          db.delete(links).where(eq(links.id, id)).run();
        }),
      linkedIds: (board) =>
        Effect.sync(() =>
          db
            .select({ id: issueLinear.linearId })
            .from(issueLinear)
            .innerJoin(issues, eq(issues.id, issueLinear.issue))
            .where(and(eq(issues.board, board), isNotNull(issueLinear.linearId)))
            .all()
            .flatMap((r) => (r.id ? [r.id] : [])),
        ),
      unlinked: (board) =>
        Effect.sync(() =>
          db
            .select({ id: issues.id })
            .from(issues)
            .leftJoin(issueLinear, eq(issueLinear.issue, issues.id))
            .where(and(eq(issues.board, board), eq(issues.archived, false), isNull(issueLinear.linearId)))
            .all()
            .map((r) => r.id),
        ),
      saveLink: (issue, patch) =>
        Effect.sync(() => {
          saveLink(issue, patch);
        }),
      revisionOf: (issue) =>
        Effect.sync(
          () =>
            db.select({ rev: issueLinear.rev }).from(issueLinear).where(eq(issueLinear.issue, issue)).get()?.rev ?? 0,
        ),
      recordPush: (issue, field, push) =>
        Effect.sync(() => {
          db.insert(linearPushes)
            .values({ issue, field, ...push })
            .onConflictDoUpdate({
              target: [linearPushes.issue, linearPushes.field, linearPushes.pushedMs],
              set: { value: push.value, remoteUpdatedMs: push.remoteUpdatedMs },
            })
            .run();
          const keep = db
            .select({ pushedMs: linearPushes.pushedMs })
            .from(linearPushes)
            .where(and(eq(linearPushes.issue, issue), eq(linearPushes.field, field)))
            .orderBy(desc(linearPushes.pushedMs))
            .limit(KEPT_PUSHES)
            .all()
            .map((r) => r.pushedMs);
          db.delete(linearPushes)
            .where(
              and(
                eq(linearPushes.issue, issue),
                eq(linearPushes.field, field),
                notInArray(linearPushes.pushedMs, keep),
              ),
            )
            .run();
        }),
      lastPush: (issue, field) =>
        Effect.sync(() =>
          db
            .select({
              value: linearPushes.value,
              pushedMs: linearPushes.pushedMs,
              remoteUpdatedMs: linearPushes.remoteUpdatedMs,
            })
            .from(linearPushes)
            .where(and(eq(linearPushes.issue, issue), eq(linearPushes.field, field)))
            .orderBy(desc(linearPushes.pushedMs))
            .limit(1)
            .get(),
        ),
    } satisfies IssuesRepository['Service'];
  });

  static readonly layer = Layer.effect(this, this.make);

  // What opening docket.db does around its migrations: the changes feed's and the search index's triggers are dropped
  // before them (a migration may rebuild or alter a watched table) and made again after. `migrations`: a test may start
  // from older ones, whose tables these don't know.
  static databaseHooks(migrations = MIGRATIONS.docket): Hooks {
    return {
      before: (sqlite) => {
        unwatch(sqlite);
        IssuesRepository.unindexSearch(sqlite);
      },
      after: (sqlite, pending) => {
        if (migrations !== MIGRATIONS.docket) return;
        watch(sqlite, WATCHES);
        IssuesRepository.indexSearch(sqlite, pending);
      },
    };
  }

  // The search index and its triggers made when missing (`refill`: after a migration, every issue is indexed again).
  // It runs on the connection a database is opened with, before any Effect: the entry's hooks call it.
  static indexSearch(sqlite: Sqlite, refill: boolean): void {
    sqlite.transaction(() => {
      const made = sqlite.query("select 1 from sqlite_master where type = 'table' and name = 'issue_search'").get();
      sqlite.run(
        "create virtual table if not exists issue_search using fts5(title, body, comments, tokenize = 'trigram')",
      );
      for (const trigger of SEARCH_TRIGGERS) sqlite.run(trigger);
      if (made && !refill) return;
      sqlite.run('delete from issue_search');
      sqlite.run(
        `insert into issue_search (rowid, title, body, comments) select rowid, title, body, ${COMMENTS_OF('issues.id')}
         from issues`,
      );
    })();
  }

  // The index's triggers dropped: before migrations, which may rebuild the tables they are on or read.
  static unindexSearch(sqlite: Sqlite): void {
    const made = sqlite.query(
      "select name from sqlite_master where type = 'trigger' and name like 'search\\_%' escape '\\'",
    );
    for (const { name } of made.all() as { name: string }[]) sqlite.run(`drop trigger "${name}"`);
  }
}
