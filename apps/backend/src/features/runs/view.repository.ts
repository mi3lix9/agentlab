// run_view and run_requests: reads and writes only, runs as stored (the agent's last report, no request shown over it).
import { and, asc, count, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { boards } from '@/features/boards/index.ts';
import { comments } from '@/features/comments/index.ts';
import { history, issueLinear, issues, links, relations } from '@/features/issues/index.ts';
import { runRequests, runView } from './view.schema.ts';
import { toColumns, toRun, type RunRow } from './utils/rows.ts';

export type RequestRow = typeof runRequests.$inferSelect;
export type RequestPatch = Pick<RequestRow, 'state' | 'why' | 'sentMs'>; // what the request machine moves

export type BlockRow = typeof relations.$inferSelect;
export interface BlockerFacts {
  id: string;
  board: string;
  status: string;
  number: number;
  linearKey: string | null;
  archived: boolean;
}
export type IssueMove = Pick<typeof issues.$inferInsert, 'status' | 'entered' | 'updated'> & { position?: number };

export interface RunViewStore {
  get(id: string): RunRow | undefined;
  // the newest run of each issue (by when it started)
  latestOf(issues: string[]): Map<string, RunRow>;
  ofIssues(issues: string[]): RunRow[];
  ofAgents(agents: string[], stages?: readonly string[]): RunRow[];
  countOf(issue: string): number;
  // the issue's runs, the newest first (at most `limit`)
  newest(issue: string, limit: number): RunRow[];
  insert(run: RunRow): void;
  save(id: string, patch: Partial<RunRow>): void;
  // every run in `stage`
  inStage(stage: string): string[];
  addRequest(row: RequestRow): void;
  request(id: string): RequestRow | undefined;
  saveRequest(id: string, patch: RequestPatch): void;
  // the requests of these runs that matter to what a card shows: not yet done, the oldest first
  pending(runs: string[]): RequestRow[];
  // what may tell the agent the repository when none is set: the issue's latest comments and its links
  hints(issue: string): { comments: string[]; links: string[] };
  // the ids of the issues on a board
  issuesOn(board: string): string[];
  // the issues `blocker` blocks (a Linear-only one has no id)
  blocking(blocker: string): (string | null)[];
  boardOf(issue: string): string | undefined;
  // the relations that make these issues wait, the facts of the issues that block them and the keys of their boards
  blockedBy(issues: string[]): BlockRow[];
  blockerFacts(ids: string[]): BlockerFacts[];
  boardKeys(ids: string[]): { id: string; key: string }[];
  // an issue's status follows its run, as the history tells
  moveIssue(id: string, to: IssueMove): void;
  approve(id: string, by: string, text: string): void;
  // whether an agent took the issue (history's `picked`) since it entered its status
  pickedSince(issue: string, since: number): boolean;
}

export class RunsViewRepository extends Context.Service<RunsViewRepository, RunViewStore>()(
  'agentlab/runs/RunsViewRepository',
  {
    make: Effect.map(Database, (db): RunViewStore => ({
      get: (id) => {
        const row = db.select().from(runView).where(eq(runView.id, id)).get();
        return row && toRun(row);
      },
      latestOf: (issues) => {
        const out = new Map<string, RunRow>();
        if (!issues.length) return out;
        const rows = db
          .select()
          .from(runView)
          .where(inArray(runView.issueId, issues))
          .orderBy(asc(runView.startedMs))
          .all();
        for (const row of rows) out.set(row.issueId, toRun(row)); // a later start replaces an earlier
        return out;
      },
      ofIssues: (issues) =>
        issues.length ? db.select().from(runView).where(inArray(runView.issueId, issues)).all().map(toRun) : [],
      ofAgents: (agents, stages) =>
        agents.length
          ? db
              .select()
              .from(runView)
              .where(
                stages
                  ? and(inArray(runView.agent, agents), inArray(runView.stage, [...stages] as never[]))
                  : inArray(runView.agent, agents),
              )
              .orderBy(desc(runView.updatedMs))
              .all()
              .map(toRun)
          : [],
      countOf: (issue) => db.select({ n: count() }).from(runView).where(eq(runView.issueId, issue)).get()?.n ?? 0,
      newest: (issue, limit) =>
        db
          .select()
          .from(runView)
          .where(eq(runView.issueId, issue))
          .orderBy(desc(runView.startedMs))
          .limit(limit)
          .all()
          .map(toRun),
      insert: (run) => {
        db.insert(runView)
          .values({ ...toColumns(run) } as typeof runView.$inferInsert)
          .run();
      },
      save: (id, patch) => {
        db.update(runView).set(toColumns(patch)).where(eq(runView.id, id)).run();
      },
      inStage: (stage) =>
        db
          .select({ id: runView.id })
          .from(runView)
          .where(eq(runView.stage, stage as never))
          .all()
          .map((r) => r.id),
      addRequest: (row) => {
        db.insert(runRequests).values(row).run();
      },
      request: (id) => db.select().from(runRequests).where(eq(runRequests.id, id)).get(),
      saveRequest: (id, patch) => {
        db.update(runRequests).set(patch).where(eq(runRequests.id, id)).run();
      },
      pending: (runs) =>
        runs.length
          ? db
              .select()
              .from(runRequests)
              .where(and(inArray(runRequests.runId, runs), inArray(runRequests.state, ['queued', 'sent', 'refused'])))
              .orderBy(asc(runRequests.createdMs), sql`rowid`)
              .all()
          : [],
      hints: (issue) => {
        const said = db
          .select({ body: comments.body })
          .from(comments)
          .where(and(eq(comments.issue, issue), eq(comments.deleted, false)))
          .orderBy(desc(comments.created))
          .limit(50)
          .all();
        const linked = db
          .select({ url: links.url })
          .from(links)
          .where(and(eq(links.issue, issue), eq(links.gone, false)))
          .limit(50)
          .all();
        return { comments: said.map((c) => c.body.slice(0, 4000)), links: linked.map((l) => l.url) };
      },
      issuesOn: (board) =>
        db
          .select({ id: issues.id })
          .from(issues)
          .where(eq(issues.board, board))
          .all()
          .map((i) => i.id),
      blocking: (blocker) =>
        db
          .select({ to: relations.to })
          .from(relations)
          .where(and(eq(relations.issue, blocker), eq(relations.type, 'blocks')))
          .all()
          .map((r) => r.to),
      boardOf: (issue) => db.select({ board: issues.board }).from(issues).where(eq(issues.id, issue)).get()?.board,
      blockedBy: (ids) =>
        db
          .select()
          .from(relations)
          .where(and(inArray(relations.to, ids), eq(relations.type, 'blocks'), eq(relations.gone, false)))
          .all(),
      blockerFacts: (ids) =>
        db
          .select({
            id: issues.id,
            board: issues.board,
            status: issues.status,
            number: issues.number,
            linearKey: issueLinear.linearKey,
            archived: issues.archived,
          })
          .from(issues)
          .leftJoin(issueLinear, eq(issueLinear.issue, issues.id))
          .where(inArray(issues.id, ids))
          .all(),
      boardKeys: (ids) =>
        db.select({ id: boards.id, key: boards.key }).from(boards).where(inArray(boards.id, ids)).all(),
      moveIssue: (id, to) => {
        db.update(issues).set(to).where(eq(issues.id, id)).run();
      },
      approve: (id, by, text) => {
        db.update(issues).set({ approved: { by, text } }).where(eq(issues.id, id)).run();
      },
      pickedSince: (issue, since) =>
        db
          .select({ id: history.id })
          .from(history)
          .where(and(eq(history.issue, issue), eq(history.kind, 'picked'), gte(history.at, since)))
          .get() !== undefined,
    })),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
