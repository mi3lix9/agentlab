// Moving issues to another board: the status by its type, labels by name (made there when missing), a new key with the
// old one still finding it, the history saying so, and the Linear link kept, moved to the target's team, or kept as a
// link when the target does not sync Linear. An issue its agent is working on stays.
import { describe, expect, test } from 'bun:test';
import { docketInbox as inbox } from '#tests/backend/support/docket/inbox.ts';
import {
  createBoard,
  deleteBoard,
  setLabels,
  setPipeline,
  setProjects,
} from '#tests/backend/support/docket/legacy/boards.ts';
import { comment } from '#tests/backend/support/docket/legacy/comments.ts';
import {
  createIssue,
  historyOf,
  linksOf,
  moveIssue,
  moveIssues,
  saveLink,
} from '#tests/backend/support/docket/legacy/issues.ts';
import { OMAR, SARA, person, refused, teamBoard } from '#tests/backend/support/docket/helpers.ts';
import { boardOf, push, setKey, setup } from '#tests/backend/support/docket/linear-fake.ts';

async function boards() {
  const s = await setup();
  const mine = createBoard(s.w.ctx, person(SARA), 'private', 'SARA', 'Sara’s');
  return { ...s, team: boardOf(s.w, s.board), mine };
}

// The issue as if it came from Linear's team `team`, on a board that syncs it.
function linked(s: Awaited<ReturnType<typeof boards>>, id: string, board: string, team: string) {
  const row = boardOf(s.w, board);
  s.w.ctx.boards.saveLinear(row, { ...row.linear, on: true, team, state: 'ok' });
  saveLink(s.w.ctx, id, {
    linearId: 'lin-1',
    linearKey: 'LIN-1',
    linearUrl: 'https://linear.app/x/issue/LIN-1',
  });
}

describe('moving issues to another board', () => {
  test('a private issue goes to a team board: status by type, labels by name, a new key, the old one finds it', async () => {
    const s = await boards();
    setLabels(s.w.ctx, person(SARA), s.mine.id, [{ name: 'ui', color: '#f2994a' }]);
    setProjects(s.w.ctx, person(SARA), s.mine.id, [{ name: 'Side', repo: '' }]);
    const ready = s.w.ctx.boards.statuses(s.mine.id).find((x) => x.role === 'ready')?.id ?? '';
    const issue = await createIssue(s.w.ctx, person(SARA), s.mine, {
      title: 'Passkeys',
      labels: ['ui'],
      project: 'Side',
      status: ready,
    });
    const [result] = await moveIssues(s.w.ctx, person(SARA), ['SARA-1'], 'ENG');
    expect(result).toMatchObject({ issue: 'SARA-1', moved: true, to: 'ENG-1', why: 'ENG has no project Side' });
    const now = s.w.ctx.issues.get(issue.id);
    expect(s.w.ctx.boards.status(s.team.id, now.status)?.role).toBe('ready');
    expect(now).toMatchObject({
      board: s.team.id,
      labels: ['ui'],
      project: '',
      assignee: { kind: 'person', email: SARA },
    });
    expect(s.w.ctx.boards.labels(s.team.id)).toEqual([{ name: 'ui', color: '#f2994a' }]);
    expect(s.w.ctx.issues.find('SARA-1')?.id).toBe(issue.id);
    expect(s.w.ctx.issues.find('ENG-1')?.id).toBe(issue.id);
    expect(historyOf(s.w.ctx, issue.id)[0]).toMatchObject({ kind: 'moved_board', from: 'SARA-1', to: 'ENG-1' });
  });

  test('a notice follows its issue to the new board, and deleting the old board keeps it', async () => {
    const s = await boards();
    const ops = await teamBoard(s.w, 'OPS');
    const issue = await createIssue(s.w.ctx, person(SARA), ops, { title: 'Passkeys' });
    await comment(s.w.ctx, person(SARA), issue.id, '@omar a look?');
    const mention = () => inbox(s.w.ctx, OMAR).items.filter((n) => n.kind === 'mention');
    expect(mention()).toMatchObject([{ issue: 'OPS-1', board: 'OPS' }]);
    await moveIssues(s.w.ctx, person(SARA), [issue.id], 'ENG');
    expect(mention()).toMatchObject([{ issue: 'ENG-1', board: 'ENG', title: 'Passkeys' }]);
    await deleteBoard(s.w.ctx, person(SARA), ops.id, 'OPS');
    expect(mention()).toMatchObject([{ issue: 'ENG-1', board: 'ENG' }]);
  });

  test('the caller edits both boards; an issue its agent is working on stays, saying why', async () => {
    const s = await boards();
    await setPipeline(s.w.ctx, person(SARA), s.team.id, { repo: 'acme/app' });
    const omarsOwn = createBoard(s.w.ctx, person(OMAR), 'private', 'OMAR', 'Omar’s');
    const issue = await createIssue(s.w.ctx, person(SARA), s.team, {
      title: 'Running',
      assignee: { kind: 'agent', agent: 'sara' },
    });
    await refused(moveIssues(s.w.ctx, person(SARA), [issue.id], omarsOwn.key), 'No such board');
    const ready = s.w.ctx.boards.statuses(s.team.id).find((x) => x.role === 'ready')?.id ?? '';
    await moveIssue(s.w.ctx, person(SARA), issue.id, ready);
    const still = await createIssue(s.w.ctx, person(SARA), s.team, { title: 'Idle' });
    const results = await moveIssues(s.w.ctx, person(SARA), [issue.id, still.id], 'SARA');
    expect(results.map((r) => [r.moved, r.why])).toEqual([
      [false, 'Its agent is working on it: stop the run first.'],
      [true, ''],
    ]);
    expect(s.w.ctx.issues.get(issue.id).board).toBe(s.team.id);
  });

  test('an agent assignee goes along only when its owner is on the target board', async () => {
    const s = await boards();
    const omars = await createIssue(s.w.ctx, person(SARA), s.team, {
      title: 'Omar’s agent',
      assignee: { kind: 'agent', agent: 'omar' },
    });
    const saras = await createIssue(s.w.ctx, person(SARA), s.team, {
      title: 'Sara’s agent',
      assignee: { kind: 'agent', agent: 'sara' },
    });
    const results = await moveIssues(s.w.ctx, person(SARA), [omars.id, saras.id], 'SARA');
    expect(results.map((r) => [r.moved, r.why])).toEqual([
      [true, 'its assignee is not on the board'],
      [true, ''],
    ]);
    expect(s.w.ctx.issues.get(omars.id).assignee).toBeNull();
    expect(s.w.ctx.issues.get(saras.id).assignee).toEqual({ kind: 'agent', agent: 'sara' });
  });

  test('Linear: the same team keeps the link; another synced team moves it there; an unsynced board keeps it as a link', async () => {
    const s = await boards();
    const other = await teamBoard(s.w, 'OPS');
    const a = await createIssue(s.w.ctx, person(SARA), s.team, { title: 'Same team' });
    linked(s, a.id, s.team.id, 'team-1');
    linked(s, a.id, other.id, 'team-1');
    const [same] = await moveIssues(s.w.ctx, person(SARA), [a.id], 'OPS');
    expect(same).toMatchObject({ moved: true, to: 'LIN-1' });
    expect(s.w.ctx.issues.get(a.id)).toMatchObject({ linearId: 'lin-1', linearSync: { state: 'ok' } });

    // another team: Linear moves it on the next push
    await setKey(s.w.ctx, s.deps, person(SARA), s.board, 'lin_api_good');
    s.linear.add(); // lin-1 in Linear
    const row = boardOf(s.w, s.board);
    s.w.ctx.boards.saveLinear(row, { ...row.linear, on: true, team: 'team-2', state: 'ok' });
    const [moved] = await moveIssues(s.w.ctx, person(SARA), [a.id], 'ENG');
    expect(moved?.moved).toBe(true);
    expect(s.w.ctx.issues.get(a.id).linearSync.state).toBe('pending');
    expect(s.w.jobs.pushed.at(-1)).toEqual({ board: s.board, issue: a.id });
    await push(s.w.ctx, s.deps, s.board, a.id);
    expect(s.linear.calls).toContain('updateIssue lin-1 team team-2');

    // a board without Linear: the sync of it stops, Linear's issue stays a link, its Linear key still finds it
    const [off] = await moveIssues(s.w.ctx, person(SARA), [a.id], 'SARA');
    expect(off).toMatchObject({
      moved: true,
      to: 'SARA-1',
      why: 'its Linear issue stays a link; the sync of it stopped',
    });
    expect(s.w.ctx.issues.get(a.id)).toMatchObject({ linearId: '', linearKey: '' });
    expect(linksOf(s.w.ctx, a.id).map((l) => [l.title, l.url])).toEqual([
      ['LIN-1 in Linear', 'https://linear.app/x/issue/LIN-1'],
    ]);
    expect(s.w.ctx.issues.find('LIN-1')?.id).toBe(a.id);
  });
});
