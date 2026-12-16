// A board's rows: the board with its pipeline and Linear settings, who is on it, the agents it was given, and what it
// holds as a whole (statuses, labels, projects, saved views, invitations). Reads and writes of those tables, no rules.
import type { BoardRole } from '@agentlab/core/docket-model';
import { and, eq, inArray, lt, notInArray, sql, type SQL } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { newId } from '@/core/utils/ids.ts';
import {
  boardLinear,
  boardLinearTeams,
  boardPipeline,
  boards,
  grants,
  invites,
  labels,
  linearJobs,
  members,
  projects,
  statuses,
  views,
  type LinearRepair,
  type LinearSettings,
  type PipelineSettings,
} from './schema.ts';
import { boardWith } from './utils/board.ts';
import { repairOf, repairValues, sameTeams, settingsOf, settingsValues } from './utils/linear.ts';
import { pipelineOf, pipelineValues } from './utils/pipeline.ts';
import type { BoardRow, Level, StatusRow } from './utils/types.ts';

export type GrantRow = typeof grants.$inferSelect;
export type InviteRow = typeof invites.$inferSelect;
export type ProjectRow = typeof projects.$inferSelect;
export type ViewRow = typeof views.$inferSelect;
export type NewStatus = typeof statuses.$inferInsert;
export type NewProject = typeof projects.$inferInsert;

// The color of a label an issue brings that its board lacked: Linear's light grey.
const NEW_LABEL_COLOR = '#bec2c8';

export class BoardsRepository extends Context.Service<
  BoardsRepository,
  {
    readonly byId: (id: string) => Effect.Effect<BoardRow | undefined>;
    // as stored: keys are upper case
    readonly byKey: (key: string) => Effect.Effect<BoardRow | undefined>;
    // every board, or only those archived (or not)
    readonly all: (archived?: boolean) => Effect.Effect<BoardRow[]>;
    // a team board's member
    readonly roleOf: (board: string, email: string) => Effect.Effect<BoardRole | undefined>;
    readonly ownersOf: (board: string) => Effect.Effect<string[]>;
    readonly membersOf: (board: string) => Effect.Effect<{ email: string; role: BoardRole }[]>;
    readonly invitesOf: (board: string) => Effect.Effect<InviteRow[]>;
    readonly grantLevel: (board: string, agent: string) => Effect.Effect<Level | undefined>;
    readonly grantsOfBoard: (board: string) => Effect.Effect<GrantRow[]>;
    readonly grantsOfAgent: (agent: string) => Effect.Effect<GrantRow[]>;
    readonly statuses: (board: string) => Effect.Effect<StatusRow[]>;
    readonly statusesOf: (boards: string[]) => Effect.Effect<StatusRow[]>;
    readonly labels: (board: string) => Effect.Effect<{ name: string; color: string }[]>;
    readonly projects: (board: string) => Effect.Effect<ProjectRow[]>;
    readonly views: (board: string) => Effect.Effect<ViewRow[]>;
    readonly view: (id: string) => Effect.Effect<ViewRow | undefined>;
    // a new board with its statuses and, for a team board, its owner, else the agents of its person
    readonly create: (
      row: BoardRow,
      owner: string | null,
      agents: string[],
      statuses: NewStatus[],
    ) => Effect.Effect<void>;
    readonly update: (id: string, set: Partial<typeof boards.$inferInsert>) => Effect.Effect<void>;
    // the board and, by cascade, everything on it
    readonly remove: (id: string) => Effect.Effect<void>;
    // a person's place on a board; an invitation of theirs is answered by it
    readonly setMember: (board: string, email: string, role: BoardRole) => Effect.Effect<void>;
    readonly capGrants: (board: string, agents: string[]) => Effect.Effect<void>;
    // a person's place and their agents' grants gone
    readonly dropMember: (board: string, email: string, agents: string[]) => Effect.Effect<void>;
    readonly addInvite: (row: InviteRow) => Effect.Effect<void>;
    readonly dropInvite: (board: string, email: string) => Effect.Effect<void>;
    readonly setGrant: (row: GrantRow) => Effect.Effect<void>;
    readonly dropGrant: (board: string, agent: string) => Effect.Effect<void>;
    readonly saveStatuses: (rows: NewStatus[]) => Effect.Effect<void>;
    // the board's statuses but these
    readonly pruneStatuses: (board: string, keep: string[]) => Effect.Effect<void>;
    // the board's labels as given, and the ids of each in that order; the ones left out are gone from the board
    readonly saveLabels: (board: string, rows: { name: string; color: string }[]) => Effect.Effect<void>;
    // the board's labels of these names (any case), each made when the board lacks it
    readonly labelIds: (board: string, names: string[]) => Effect.Effect<string[]>;
    // a label the board lacks, of this color
    readonly addLabel: (board: string, name: string, color: string) => Effect.Effect<void>;
    // the number the board's next issue takes, and its key
    readonly nextNumber: (board: string) => Effect.Effect<{ n: number; key: string } | undefined>;
    readonly setNextNumber: (board: string, n: number) => Effect.Effect<void>;
    // the board's projects as given; the ones left out are gone from the board
    readonly saveProjects: (board: string, rows: NewProject[]) => Effect.Effect<void>;
    readonly saveView: (row: ViewRow) => Effect.Effect<void>;
    readonly dropView: (id: string) => Effect.Effect<void>;
    readonly savePipeline: (board: string, pipeline: PipelineSettings) => Effect.Effect<void>;
    readonly saveLinear: (board: string, settings: LinearSettings) => Effect.Effect<void>;
    // the ids of the boards whose Linear sync is on (not archived); those a re-sync older than `version` last read
    readonly syncedBoards: () => Effect.Effect<string[]>;
    readonly unrepairedBoards: (version: number) => Effect.Effect<string[]>;
    // a project of the board that now follows Linear's, and one a Linear issue brought
    readonly linkProject: (id: string, linear: string) => Effect.Effect<void>;
    readonly addProject: (row: NewProject) => Effect.Effect<void>;
  }
>()('agentlab/boards/BoardsRepository') {
  static readonly make = Effect.gen(function* make() {
    const db = yield* Database;

    // The boards a condition holds for, with their pipeline and Linear settings.
    const boardsWhere = (where?: SQL): BoardRow[] => {
      const rows = db
        .select({ board: boards, pipeline: boardPipeline })
        .from(boards)
        .leftJoin(boardPipeline, eq(boardPipeline.board, boards.id))
        .where(where)
        .all();
      const ids = rows.map((r) => r.board.id);
      const settings = new Map(
        db
          .select()
          .from(boardLinear)
          .where(inArray(boardLinear.board, ids))
          .all()
          .map((r) => [r.board, r]),
      );
      const teams = new Map<string, LinearSettings['teams']>();
      for (const t of db.select().from(boardLinearTeams).where(inArray(boardLinearTeams.board, ids)).all()) {
        teams.set(t.board, [...(teams.get(t.board) ?? []), { id: t.id, key: t.key, name: t.name }]);
      }
      const repairs = new Map<string, LinearRepair>(
        db
          .select()
          .from(linearJobs)
          .where(and(inArray(linearJobs.board, ids), eq(linearJobs.kind, 'repair')))
          .all()
          .map((j) => [j.board, repairOf(j)]),
      );
      return rows.map(({ board, pipeline }) =>
        boardWith(
          board,
          pipelineOf(pipeline),
          settingsOf(settings.get(board.id) ?? null, teams.get(board.id) ?? [], repairs.get(board.id)),
        ),
      );
    };

    const writePipeline = (board: string, pipeline: PipelineSettings): void => {
      const values = pipelineValues(pipeline);
      db.insert(boardPipeline)
        .values({ board, ...values })
        .onConflictDoUpdate({ target: boardPipeline.board, set: values })
        .run();
    };

    const writeLinear = (board: string, s: LinearSettings): void => {
      const values = settingsValues(s);
      db.insert(boardLinear)
        .values({ board, ...values })
        .onConflictDoUpdate({ target: boardLinear.board, set: values })
        .run();
      const kept = db.select().from(boardLinearTeams).where(eq(boardLinearTeams.board, board)).all();
      if (!sameTeams(kept, s.teams)) {
        db.delete(boardLinearTeams).where(eq(boardLinearTeams.board, board)).run();
        for (const t of s.teams)
          db.insert(boardLinearTeams)
            .values({ board, ...t })
            .onConflictDoNothing()
            .run();
      }
      const r = s.repair;
      const state = r?.state;
      if (!r || !state) {
        db.delete(linearJobs)
          .where(and(eq(linearJobs.board, board), eq(linearJobs.kind, 'repair')))
          .run();
        return;
      }
      const job = repairValues(r, state);
      db.insert(linearJobs)
        .values({ board, kind: 'repair', ...job })
        .onConflictDoUpdate({ target: [linearJobs.board, linearJobs.kind], set: job })
        .run();
    };

    const makeLabelIds = (board: string, names: string[]): string[] => {
      const ids: string[] = [];
      for (const name of names) {
        const known = db
          .select({ id: labels.id })
          .from(labels)
          .where(and(eq(labels.board, board), sql`lower(${labels.name}) = lower(${name})`))
          .get();
        const id = known?.id ?? newId();
        if (!known) db.insert(labels).values({ id, board, name, color: NEW_LABEL_COLOR }).run();
        ids.push(id);
      }
      return ids;
    };

    return {
      byId: (id) => Effect.sync(() => boardsWhere(eq(boards.id, id))[0]),
      byKey: (key) => Effect.sync(() => boardsWhere(eq(boards.key, key))[0]),
      all: (archived) =>
        Effect.sync(() => boardsWhere(archived === undefined ? undefined : eq(boards.archived, archived))),
      roleOf: (board, email) =>
        Effect.sync(
          () =>
            db
              .select({ role: members.role })
              .from(members)
              .where(and(eq(members.board, board), eq(members.email, email)))
              .get()?.role,
        ),
      ownersOf: (board) =>
        Effect.sync(() =>
          db
            .select({ email: members.email })
            .from(members)
            .where(and(eq(members.board, board), eq(members.role, 'owner')))
            .all()
            .map((r) => r.email),
        ),
      membersOf: (board) =>
        Effect.sync(() =>
          db.select({ email: members.email, role: members.role }).from(members).where(eq(members.board, board)).all(),
        ),
      invitesOf: (board) => Effect.sync(() => db.select().from(invites).where(eq(invites.board, board)).all()),
      grantLevel: (board, agent) =>
        Effect.sync(
          () =>
            db
              .select({ level: grants.level })
              .from(grants)
              .where(and(eq(grants.board, board), eq(grants.agent, agent)))
              .get()?.level,
        ),
      grantsOfBoard: (board) => Effect.sync(() => db.select().from(grants).where(eq(grants.board, board)).all()),
      grantsOfAgent: (agent) => Effect.sync(() => db.select().from(grants).where(eq(grants.agent, agent)).all()),
      statuses: (board) => Effect.sync(() => db.select().from(statuses).where(eq(statuses.board, board)).all()),
      statusesOf: (ids) => Effect.sync(() => db.select().from(statuses).where(inArray(statuses.board, ids)).all()),
      labels: (board) =>
        Effect.sync(() =>
          db.select({ name: labels.name, color: labels.color }).from(labels).where(eq(labels.board, board)).all(),
        ),
      projects: (board) => Effect.sync(() => db.select().from(projects).where(eq(projects.board, board)).all()),
      views: (board) => Effect.sync(() => db.select().from(views).where(eq(views.board, board)).all()),
      view: (id) => Effect.sync(() => db.select().from(views).where(eq(views.id, id)).get()),
      create: (row, owner, agents, rows) =>
        Effect.sync(() => {
          db.transaction(() => {
            const { pipeline, linear, ...columns } = row;
            db.insert(boards).values(columns).run();
            writePipeline(row.id, pipeline);
            writeLinear(row.id, linear);
            if (owner) db.insert(members).values({ board: row.id, email: owner, role: 'owner' }).run();
            // a private board is its person's alone, so their own agents work on it
            for (const agent of agents)
              db.insert(grants)
                .values({ board: row.id, agent, level: 'work', by: row.owner })
                .onConflictDoNothing()
                .run();
            for (const s of rows) db.insert(statuses).values(s).run();
          });
        }),
      update: (id, set) =>
        Effect.sync(() => {
          if (Object.keys(set).length) db.update(boards).set(set).where(eq(boards.id, id)).run();
        }),
      remove: (id) =>
        Effect.sync(() => {
          db.delete(boards).where(eq(boards.id, id)).run();
        }),
      setMember: (board, email, role) =>
        Effect.sync(() => {
          db.insert(members)
            .values({ board, email, role })
            .onConflictDoUpdate({ target: [members.board, members.email], set: { role } })
            .run();
          db.delete(invites)
            .where(and(eq(invites.board, board), eq(invites.email, email)))
            .run();
        }),
      capGrants: (board, agents) =>
        Effect.sync(() => {
          for (const agent of agents)
            db.update(grants)
              .set({ level: 'read' })
              .where(and(eq(grants.board, board), eq(grants.agent, agent)))
              .run();
        }),
      dropMember: (board, email, agents) =>
        Effect.sync(() => {
          db.transaction(() => {
            db.delete(members)
              .where(and(eq(members.board, board), eq(members.email, email)))
              .run();
            for (const agent of agents)
              db.delete(grants)
                .where(and(eq(grants.board, board), eq(grants.agent, agent)))
                .run();
          });
        }),
      addInvite: (row) =>
        Effect.sync(() => {
          db.insert(invites).values(row).run();
        }),
      dropInvite: (board, email) =>
        Effect.sync(() => {
          db.delete(invites)
            .where(and(eq(invites.board, board), eq(invites.email, email)))
            .run();
        }),
      setGrant: (row) =>
        Effect.sync(() => {
          db.insert(grants)
            .values(row)
            .onConflictDoUpdate({ target: [grants.board, grants.agent], set: { level: row.level, by: row.by } })
            .run();
        }),
      dropGrant: (board, agent) =>
        Effect.sync(() => {
          db.delete(grants)
            .where(and(eq(grants.board, board), eq(grants.agent, agent)))
            .run();
        }),
      saveStatuses: (rows) =>
        Effect.sync(() => {
          for (const s of rows) db.insert(statuses).values(s).onConflictDoUpdate({ target: statuses.id, set: s }).run();
        }),
      pruneStatuses: (board, keep) =>
        Effect.sync(() => {
          db.delete(statuses)
            .where(and(eq(statuses.board, board), notInArray(statuses.id, keep)))
            .run();
        }),
      saveLabels: (board, rows) =>
        Effect.sync(() => {
          // a label kept (any case) keeps its issues; one left out goes from them too
          db.transaction(() => {
            const ids = makeLabelIds(
              board,
              rows.map((l) => l.name),
            );
            rows.forEach((l, n) => {
              db.update(labels)
                .set(l)
                .where(eq(labels.id, ids[n] ?? ''))
                .run();
            });
            db.delete(labels)
              .where(and(eq(labels.board, board), notInArray(labels.id, ids)))
              .run();
          });
        }),
      labelIds: (board, names) => Effect.sync(() => makeLabelIds(board, names)),
      addLabel: (board, name, color) =>
        Effect.sync(() => {
          db.insert(labels).values({ id: newId(), board, name, color }).run();
        }),
      nextNumber: (board) =>
        Effect.sync(() => {
          const row = db
            .select({ n: boards.nextNumber, key: boards.key })
            .from(boards)
            .where(eq(boards.id, board))
            .get();
          return row ? { n: row.n, key: row.key } : undefined;
        }),
      setNextNumber: (board, n) =>
        Effect.sync(() => {
          db.update(boards).set({ nextNumber: n }).where(eq(boards.id, board)).run();
        }),
      saveProjects: (board, rows) =>
        Effect.sync(() => {
          // a project left out leaves its issues without one
          db.transaction(() => {
            for (const p of rows)
              db.insert(projects).values(p).onConflictDoUpdate({ target: projects.id, set: p }).run();
            db.delete(projects)
              .where(
                and(
                  eq(projects.board, board),
                  notInArray(
                    projects.id,
                    rows.map((p) => p.id),
                  ),
                ),
              )
              .run();
          });
        }),
      saveView: (row) =>
        Effect.sync(() => {
          db.insert(views).values(row).onConflictDoUpdate({ target: views.id, set: row }).run();
        }),
      dropView: (id) =>
        Effect.sync(() => {
          db.delete(views).where(eq(views.id, id)).run();
        }),
      savePipeline: (board, pipeline) =>
        Effect.sync(() => {
          writePipeline(board, pipeline);
        }),
      saveLinear: (board, settings) =>
        Effect.sync(() => {
          writeLinear(board, settings);
        }),
      syncedBoards: () =>
        Effect.sync(() =>
          db
            .select({ id: boardLinear.board })
            .from(boardLinear)
            .innerJoin(boards, eq(boards.id, boardLinear.board))
            .where(and(eq(boardLinear.on, true), eq(boards.archived, false)))
            .all()
            .map((b) => b.id),
        ),
      unrepairedBoards: (version) =>
        Effect.sync(() =>
          db
            .select({ id: boardLinear.board })
            .from(boardLinear)
            .innerJoin(boards, eq(boards.id, boardLinear.board))
            .where(and(eq(boardLinear.on, true), eq(boards.archived, false), lt(boardLinear.repaired, version)))
            .all()
            .map((b) => b.id),
        ),
      linkProject: (id, linear) =>
        Effect.sync(() => {
          db.update(projects).set({ linear }).where(eq(projects.id, id)).run();
        }),
      addProject: (row) =>
        Effect.sync(() => {
          db.insert(projects).values(row).run();
        }),
    } satisfies BoardsRepository['Service'];
  });

  static readonly layer = Layer.effect(this, this.make);
}
