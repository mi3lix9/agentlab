// Deleting a board for good and bringing an archived one back: only its owners, only once its key or name is typed;
// its jobs cancelled and its runs stopped first, then everything on it gone, its files and Linear key with it.
import { afterAll, describe, expect, test } from 'bun:test';
import { proof } from '@agentlab/platform/auth';
import { count, eq, inArray, or, type SQL } from 'drizzle-orm';
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import type { FastifyInstance } from 'fastify';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { edgeOf } from '#backend/src/entry/docket.ts';
import {
  boardFor,
  createBoard,
  invite,
  setGrant,
  setMember,
  setPipeline,
} from '#tests/backend/support/docket/legacy/boards.ts';
import { comment, react } from '#tests/backend/support/docket/legacy/comments.ts';
import { createIssue, moveIssue, moveIssues, relate } from '#tests/backend/support/docket/legacy/issues.ts';
import {
  boards,
  grants,
  invites,
  labels,
  members,
  statuses,
  type StatusRow,
} from '#backend/src/features/boards/index.ts';
import { comments, reactions } from '#backend/src/features/comments/index.ts';
import { notices } from '#backend/src/features/inbox/index.ts';
import { docketInbox as inbox } from '#tests/backend/support/docket/inbox.ts';
import { history, issues, relations, subscribers } from '#backend/src/features/issues/index.ts';
import { runView } from '#backend/src/features/runs/index.ts';
import { clusterOf } from '#tests/backend/support/docket/memory.ts';
import { ADA, OMAR, SARA, person, teamBoard, world, type World } from '#tests/backend/support/docket/helpers.ts';

const KEY = new Uint8Array(32).fill(7);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const OMARS = { kind: 'agent', agent: 'omar' } as const;

const temps: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'docket-delete-'));
  temps.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function as(email: string): Record<string, string> {
  return { 'x-agentlab-user': email, 'x-agentlab-proof': proof(KEY, email, '', '') };
}

interface Setup {
  w: World;
  a: FastifyInstance;
  files: string;
  secrets: string;
  board: ReturnType<typeof createBoard>;
}

async function setup(): Promise<Setup> {
  const files = temp();
  const secrets = temp();
  const w = world(clusterOf(), edgeOf(files, secrets));
  const a = w.app({ trust: () => ({ key: KEY, publishedOwner: '', allowNone: false }) });
  const board = await teamBoard(w);
  await setMember(w.ctx, person(SARA), board.id, ADA, 'viewer');
  return { w, a, files, secrets, board };
}

async function post(a: FastifyInstance, email: string, path: string, payload: Record<string, unknown>) {
  const res = await a.inject({ method: 'POST', url: `/api/docket/${path}`, headers: as(email), payload });
  return { status: res.statusCode, body: res.json<Record<string, unknown>>() };
}

async function boardsOf(a: FastifyInstance, email: string) {
  const res = await a.inject({ method: 'GET', url: '/api/docket/boards', headers: as(email) });
  return res.json<{ boards: { key: string }[]; archived: { key: string; issues: number; linear: boolean }[] }>();
}

const ready = (rows: StatusRow[]) => rows.find((s) => s.role === 'ready')?.id ?? '';

describe('deleting a board', () => {
  test('only its owners, and only once its key or name is typed', async () => {
    const { a, board } = await setup();
    expect((await post(a, OMAR, 'delete-board', { board: board.id, confirm: 'ENG' })).status).toBe(403); // a member
    expect((await post(a, ADA, 'delete-board', { board: board.id, confirm: 'ENG' })).status).toBe(403); // a viewer
    const wrong = await post(a, SARA, 'delete-board', { board: board.id, confirm: 'ENGG' });
    expect([wrong.status, wrong.body['error']]).toEqual([400, 'Type ENG to delete the board.']);
    expect((await boardsOf(a, SARA)).boards.map((b) => b.key)).toEqual(['ENG']);
    expect((await post(a, SARA, 'delete-board', { board: board.id, confirm: ' engineering ' })).status).toBe(200);
    expect((await boardsOf(a, SARA)).boards).toEqual([]);
  });

  test('a private board’s person deletes it by its key in any case', async () => {
    const { w, a } = await setup();
    const mine = createBoard(w.ctx, person(OMAR), 'private', 'ME', 'Mine');
    expect((await post(a, SARA, 'delete-board', { board: mine.id, confirm: 'ME' })).status).toBe(404);
    const done = await post(a, OMAR, 'delete-board', { board: mine.id, confirm: 'me' });
    expect([done.status, done.body['message']]).toEqual([200, 'Deleted Mine.']);
  });

  test('its jobs are cancelled and its running runs stopped first, then all on it goes, its files and key too', async () => {
    const { w, a, files, secrets, board } = await setup();
    await setPipeline(w.ctx, person(SARA), board.id, { repo: 'acme/app' });
    await setGrant(w.ctx, person(OMAR), board.id, 'omar', 'work');
    await invite(w.ctx, board, 'guest@example.com', SARA);
    const running = await createIssue(w.ctx, person(OMAR), board, { title: 'Fix login', assignee: OMARS });
    await moveIssue(w.ctx, person(OMAR), running.id, ready(w.ctx.boards.statuses(board.id)));
    const runId = w.ctx.runs.idsOf(running.id, 1)[0] ?? '';
    expect(runId).not.toBe('');
    const said = await comment(w.ctx, person(SARA), running.id, 'Looks right @omar');
    react(w.ctx, person(OMAR), said.comment.id, '👍');
    const up = await a.inject({
      method: 'POST',
      url: `/api/docket/upload?board=ENG&issue=${running.id}&name=shot.png`,
      headers: { ...as(SARA), 'content-type': 'image/png' },
      payload: Buffer.from(PNG),
    });
    expect(up.statusCode).toBe(200);
    mkdirSync(join(secrets, 'linear'), { recursive: true });
    writeFileSync(join(secrets, 'linear', `${board.id}.key`), 'lin_api_test');
    const blocker = await createIssue(w.ctx, person(SARA), board, { title: 'Rotate keys' });
    await relate(w.ctx, person(SARA), blocker.id, 'blocks', running.id);
    // another board, its issue and its upload stay
    const other = createBoard(w.ctx, person(SARA), 'team', 'OPS', 'Operations');
    const kept = await createIssue(w.ctx, person(SARA), other, { title: 'Keep me' });
    const otherUpload = await a.inject({
      method: 'POST',
      url: '/api/docket/upload?board=OPS&name=kept.png',
      headers: { ...as(SARA), 'content-type': 'image/png' },
      payload: Buffer.from(PNG),
    });
    const keptId = otherUpload.json<{ id: string }>().id;
    w.jobs.dispatched.length = 0;

    expect((await post(a, SARA, 'delete-board', { board: 'ENG', confirm: 'ENG' })).status).toBe(200);

    expect(w.jobs.cancelled).toEqual([{ board: board.id, issues: [blocker.id, running.id].sort(), by: SARA }]);
    expect(w.jobs.scheduled.get(board.id)).toBe(false);
    expect(w.jobs.calls('stopRun')).toEqual([
      { call: 'stopRun', agent: 'omar', issue: running.id, input: { runId, by: `person:${SARA}` } },
    ]);
    const left = (table: SQLiteTable, where: SQL | undefined) =>
      w.ctx.db.select({ n: count() }).from(table).where(where).get()?.n;
    expect(left(boards, eq(boards.id, board.id))).toBe(0);
    expect(left(issues, eq(issues.board, board.id))).toBe(0);
    expect(left(statuses, eq(statuses.board, board.id))).toBe(0);
    expect(left(labels, eq(labels.board, board.id))).toBe(0);
    expect(left(members, eq(members.board, board.id))).toBe(0);
    expect(left(invites, eq(invites.board, board.id))).toBe(0);
    expect(left(grants, eq(grants.board, board.id))).toBe(0);
    expect(left(notices, eq(notices.board, board.id))).toBe(0);
    expect(left(notices, eq(notices.issue, running.id))).toBe(0);
    expect(left(comments, eq(comments.issue, running.id))).toBe(0);
    expect(left(reactions, eq(reactions.comment, said.comment.id))).toBe(0);
    expect(left(history, eq(history.issue, running.id))).toBe(0);
    expect(left(subscribers, eq(subscribers.issue, running.id))).toBe(0);
    expect(left(runView, eq(runView.issueId, running.id))).toBe(0);
    expect(left(relations, or(eq(relations.issue, blocker.id), eq(relations.to, running.id)))).toBe(0);
    expect(left(issues, inArray(issues.id, [kept.id]))).toBe(1);
    expect(boardFor(w.ctx, person(SARA), 'OPS', 'owner').id).toBe(other.id);
    expect(readdirSync(files).sort()).toEqual([keptId, `${keptId}.json`]);
    expect(existsSync(join(secrets, 'linear', `${board.id}.key`))).toBe(false);
    expect(w.ctx.issues.find('ENG-1')).toBeUndefined();
  });

  test('a notice follows its issue to another board: kept when the old board goes, gone with the new one', async () => {
    const { w, a, board } = await setup();
    const issue = await createIssue(w.ctx, person(SARA), board, { title: 'Passkeys' });
    await comment(w.ctx, person(SARA), issue.id, 'Have a look @omar');
    const other = createBoard(w.ctx, person(SARA), 'team', 'OPS', 'Operations');
    await setMember(w.ctx, person(SARA), other.id, OMAR, 'member');
    await moveIssues(w.ctx, person(SARA), [issue.id], 'OPS');
    expect((await post(a, SARA, 'delete-board', { board: board.id, confirm: 'ENG' })).status).toBe(200);
    const mentions = () => inbox(w.ctx, OMAR).items.filter((n) => n.kind === 'mention');
    expect(mentions()).toMatchObject([{ issue: 'OPS-1', board: 'OPS', title: 'Passkeys' }]);
    expect((await post(a, SARA, 'delete-board', { board: other.id, confirm: 'OPS' })).status).toBe(200);
    expect(mentions()).toEqual([]);
  });
});

describe('archived boards', () => {
  test('its owners see it under Archived and bring it back; members and viewers cannot', async () => {
    const { w, a, board } = await setup();
    await createIssue(w.ctx, person(SARA), board, { title: 'One' });
    expect((await post(a, OMAR, 'archive-board', { board: board.id })).status).toBe(403);
    expect((await post(a, SARA, 'archive-board', { board: board.id })).status).toBe(200);
    expect(await boardsOf(a, SARA)).toMatchObject({
      boards: [],
      archived: [{ key: 'ENG', issues: 1, linear: false }],
    });
    expect((await boardsOf(a, OMAR)).archived).toEqual([]);
    expect((await boardsOf(a, ADA)).archived).toEqual([]);
    expect((await post(a, OMAR, 'restore-board', { board: board.id })).status).toBe(403);
    expect((await post(a, ADA, 'restore-board', { board: board.id })).status).toBe(403);
    const back = await post(a, SARA, 'restore-board', { board: 'eng' });
    expect([back.status, back.body['message']]).toEqual([200, 'Engineering is back.']);
    expect((await boardsOf(a, OMAR)).boards.map((b) => b.key)).toEqual(['ENG']);
    expect((await boardsOf(a, SARA)).archived).toEqual([]);
    expect((await post(a, SARA, 'restore-board', { board: board.id })).status).toBe(400); // not archived
  });

  test('an archived board is deleted from there too', async () => {
    const { a, board } = await setup();
    await post(a, SARA, 'archive-board', { board: board.id });
    expect((await post(a, OMAR, 'delete-board', { board: board.id, confirm: 'ENG' })).status).toBe(403);
    expect((await post(a, SARA, 'delete-board', { board: board.id, confirm: 'ENG' })).status).toBe(200);
    expect((await boardsOf(a, SARA)).archived).toEqual([]);
  });
});
