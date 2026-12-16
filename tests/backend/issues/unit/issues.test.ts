// Issues: where they sit in a status, their fields checked with each change in the history, sub-issues, relations,
// bulk edits that change every picked issue or none, archiving, and who follows them.
import { describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { followers } from '#tests/backend/support/docket/inbox.ts';
import { setMember } from '#tests/backend/support/docket/legacy/boards.ts';
import { comment, deleteComment } from '#tests/backend/support/docket/legacy/comments.ts';
import {
  archivedOf,
  archiveIssue,
  boardView,
  bulk,
  card,
  createIssue,
  editIssue,
  historyOf,
  log,
  moveIssue,
  positionBefore,
  relate,
  relationsOf,
  setSubscribed,
  unarchiveIssue,
  unrelate,
} from '#tests/backend/support/docket/legacy/issues.ts';
import { issues } from '#backend/src/features/issues/index.ts';
import { ADA, OMAR, SARA, agentWho, person, refused, teamBoard, world } from '#tests/backend/support/docket/helpers.ts';

async function setup() {
  const w = world();
  const board = await teamBoard(w);
  const statuses = w.ctx.boards.statuses(board.id);
  const role = (r: string) => statuses.find((s) => s.role === r)?.id ?? '';
  return { w, board, role };
}

describe('positions', () => {
  test('a new issue goes to the end of its status; a move goes before another', async () => {
    const { w, board, role } = await setup();
    const a = await createIssue(w.ctx, person(SARA), board, { title: 'A' });
    const b = await createIssue(w.ctx, person(SARA), board, { title: 'B' });
    const c = await createIssue(w.ctx, person(SARA), board, { title: 'C' });
    expect([a.position, b.position, c.position]).toEqual([1, 2, 3]);
    await moveIssue(w.ctx, person(SARA), c.id, role('backlog'), a.id);
    const order = (await boardView(w.ctx, person(SARA), board.id)).issues.map((i) => i.title);
    expect(order).toEqual(['C', 'A', 'B']);
    await moveIssue(w.ctx, person(SARA), 'ENG-1', role('working'));
    expect(w.ctx.issues.get(a.id).status).toBe(role('working'));
    expect(historyOf(w.ctx, a.id)[0]).toMatchObject({ kind: 'moved', from: 'Backlog', to: 'Working', by: 'Sara' });
  });

  test('a gap too small to split renumbers the status', async () => {
    const { w, board, role } = await setup();
    const a = await createIssue(w.ctx, person(SARA), board, { title: 'A' });
    const b = await createIssue(w.ctx, person(SARA), board, { title: 'B' });
    for (let n = 0; n < 60; n++) {
      const pos = positionBefore(w.ctx, board.id, role('backlog'), b.id, a.id);
      w.ctx.db.update(issues).set({ position: pos }).where(eq(issues.id, a.id)).run();
    }
    const positions = [w.ctx.issues.get(a.id).position, w.ctx.issues.get(b.id).position];
    expect(positions[0]).toBeLessThan(positions[1] ?? 0);
    expect((positions[1] ?? 0) - (positions[0] ?? 0)).toBeGreaterThan(1e-6);
  });
});

describe('fields', () => {
  test('each is checked and each change is in the history under who made it', async () => {
    const { w, board } = await setup();
    const issue = await createIssue(w.ctx, person(SARA), board, { title: '  Login   breaks ', priority: 2 });
    expect(issue.title).toBe('Login breaks');
    expect(issue.assignee).toEqual({ kind: 'person', email: SARA }); // a person's new issue is theirs
    await refused(editIssue(w.ctx, person(OMAR), 'ENG-1', { priority: 7 }), 'Priority is 0');
    await refused(editIssue(w.ctx, person(OMAR), 'ENG-1', { estimate: 4 }), 'An estimate is one of');
    await refused(editIssue(w.ctx, person(OMAR), 'ENG-1', { due: '3 May' }), 'YYYY-MM-DD');
    await refused(editIssue(w.ctx, person(OMAR), 'ENG-1', { title: ' ' }), 'needs a title');
    await refused(editIssue(w.ctx, person(OMAR), 'ENG-1', { project: 'nope' }), 'projects');
    const ada = { kind: 'person', email: 'ada@example.com' } as const;
    await refused(editIssue(w.ctx, person(OMAR), 'ENG-1', { assignee: ada }), 'is not on this board');
    const rex = { kind: 'agent', agent: 'omar', companion: 'rex' } as const;
    await refused(editIssue(w.ctx, person(OMAR), 'ENG-1', { assignee: rex }), 'has no companion @rex');
    const edited = await editIssue(w.ctx, person(OMAR), 'ENG-1', {
      priority: 1,
      estimate: 5,
      due: '2027-01-02',
      labels: ['bug', 'Bug', ' ux '],
      body: 'Steps',
    });
    expect([edited.priority, edited.estimate, edited.due, edited.labels]).toEqual([1, 5, '2027-01-02', ['bug', 'ux']]);
    const changes = historyOf(w.ctx, issue.id).filter((h) => h.kind === 'edited');
    expect(changes.map((h) => h.detail).sort()).toEqual(['body', 'due', 'estimate', 'labels', 'priority']);
    expect(changes.find((h) => h.detail === 'priority')).toMatchObject({ by: 'Omar', from: '2', to: '1' });
    await editIssue(w.ctx, person(OMAR), 'ENG-1', { priority: 1 }); // the same value is no change
    expect(historyOf(w.ctx, issue.id).filter((h) => h.kind === 'edited')).toHaveLength(5);
  });

  test('a viewer reads and cannot change; someone not on the board is told it does not exist', async () => {
    const { w, board } = await setup();
    await createIssue(w.ctx, person(SARA), board, { title: 'A' });
    await setMember(w.ctx, person(SARA), board.id, OMAR, 'viewer');
    await refused(editIssue(w.ctx, person(OMAR), 'ENG-1', { title: 'B' }), 'not change it');
    await refused(editIssue(w.ctx, person('ada@example.com'), 'ENG-1', { title: 'B' }), 'No such issue.');
    await refused(createIssue(w.ctx, person(OMAR), board, { title: 'B' }), 'can’t add issues');
  });

  test('new issues never start done; an issue is found by its identifier in any case', async () => {
    const { w, board, role } = await setup();
    await refused(createIssue(w.ctx, person(SARA), board, { title: 'X', status: role('done') }), 'not done');
    const made = await createIssue(w.ctx, person(SARA), board, { title: 'X' });
    expect(w.ctx.issues.find('eng-1')?.id).toBe(made.id);
    expect(w.ctx.issues.find(made.id)?.id).toBe(made.id);
    expect(w.ctx.issues.find('ENG-9')).toBeUndefined();
  });
});

describe('sub-issues', () => {
  test('never loop, stay on their board, and their parent counts their progress', async () => {
    const { w, board, role } = await setup();
    const parent = await createIssue(w.ctx, person(SARA), board, { title: 'Parent' });
    const child = await createIssue(w.ctx, person(SARA), board, { title: 'Child', parent: 'ENG-1' });
    const grandchild = await createIssue(w.ctx, person(SARA), board, { title: 'Grandchild', parent: child.id });
    await refused(
      editIssue(w.ctx, person(SARA), parent.id, { parent: grandchild.id }),
      'That issue is under this one.',
    );
    await refused(editIssue(w.ctx, person(SARA), parent.id, { parent: parent.id }), 'can be under');
    await createIssue(w.ctx, person(SARA), board, { title: 'Second child', parent: parent.id });
    await moveIssue(w.ctx, person(SARA), child.id, role('done'));
    expect(card(w.ctx, w.ctx.issues.get(parent.id), board, SARA).children).toEqual([1, 2]);
  });
});

describe('relations', () => {
  test('show both ways; an open blocker marks the issue blocked until it is done', async () => {
    const { w, board, role } = await setup();
    const a = await createIssue(w.ctx, person(SARA), board, { title: 'A' });
    const b = await createIssue(w.ctx, person(SARA), board, { title: 'B' });
    await relate(w.ctx, person(SARA), b.id, 'blocked_by', a.id);
    await relate(w.ctx, person(SARA), a.id, 'blocks', b.id); // the same relation is kept once
    await relate(w.ctx, person(SARA), a.id, 'related', b.id);
    await relate(w.ctx, person(SARA), b.id, 'related', a.id);
    expect(relationsOf(w.ctx, a.id).map((r) => r.type)).toEqual(['blocks', 'related']);
    expect(relationsOf(w.ctx, b.id).map((r) => r.type)).toEqual(['blocked_by', 'related']);
    expect(card(w.ctx, w.ctx.issues.get(b.id), board, SARA).blocked).toBe(true);
    await moveIssue(w.ctx, person(SARA), a.id, role('done'));
    expect(card(w.ctx, w.ctx.issues.get(b.id), board, SARA).blocked).toBe(false);
    await refused(relate(w.ctx, person(SARA), a.id, 'blocks', a.id), 'Pick another issue.');
    const other = await teamBoard(w, 'OPS');
    const elsewhere = await createIssue(w.ctx, person(SARA), other, { title: 'Elsewhere' });
    await refused(relate(w.ctx, person(SARA), a.id, 'related', elsewhere.id), 'same board');
    const rel = relationsOf(w.ctx, a.id)[0];
    await refused(unrelate(w.ctx, person(SARA), elsewhere.id, rel?.id ?? ''), 'No such relation.');
    await unrelate(w.ctx, person(SARA), b.id, rel?.id ?? '');
    expect(relationsOf(w.ctx, a.id).map((r) => r.type)).toEqual(['related']);
  });
});

describe('bulk edits', () => {
  test('change every picked issue, or none when one value does not fit one of them', async () => {
    const { w, board, role } = await setup();
    const a = await createIssue(w.ctx, person(SARA), board, { title: 'A', labels: ['bug'] });
    const b = await createIssue(w.ctx, person(SARA), board, { title: 'B' });
    await refused(bulk(w.ctx, person(SARA), [a.id, b.id], { priority: 9 }), 'Priority');
    expect(w.ctx.issues.get(a.id).priority).toBe(0);
    await refused(bulk(w.ctx, person(SARA), [a.id, 'ENG-99'], { priority: 1 }), 'No such issue.');
    expect(w.ctx.issues.get(a.id).priority).toBe(0);
    const out = await bulk(w.ctx, person(SARA), [a.id, b.id], {
      priority: 2,
      status: role('ready'),
      addLabels: ['ux'],
      removeLabels: ['BUG'],
    });
    expect(out.map((i) => [i.priority, i.status, i.labels])).toEqual([
      [2, role('ready'), ['ux']],
      [2, role('ready'), ['ux']],
    ]);
    await bulk(w.ctx, person(SARA), [a.id], { archive: true });
    expect(w.ctx.issues.get(a.id).archived).toBe(true);
  });

  test('one transaction: a change that fails on a later issue leaves the earlier ones, their history and jobs as they were', async () => {
    const { w, board, role } = await setup();
    const a = await createIssue(w.ctx, person(SARA), board, { title: 'A' });
    const b = await createIssue(w.ctx, person(SARA), board, { title: 'B' });
    const notices = w.jobs.notified.length;
    const entries = historyOf(w.ctx, a.id).length;
    // the database refuses B's change only once A's is written
    w.ctx.db.$client.run(
      "create trigger refuse_b before update of priority on issues when new.title = 'B' begin select raise(abort, 'B refused'); end",
    );
    const values = { priority: 1, status: role('ready'), assignee: { kind: 'person' as const, email: OMAR } };
    await refused(bulk(w.ctx, person(SARA), [a.id, b.id], values), 'Failed query: update "issues"');
    expect(w.ctx.issues.get(a.id)).toEqual(a);
    expect(historyOf(w.ctx, a.id)).toHaveLength(entries);
    expect(w.jobs.notified).toHaveLength(notices); // OMAR is never told of an assignment that did not happen
    w.ctx.db.$client.run('drop trigger refuse_b');
    await bulk(w.ctx, person(SARA), [a.id, b.id], values);
    expect([w.ctx.issues.get(a.id).priority, w.ctx.issues.get(b.id).priority]).toEqual([1, 1]);
    expect(w.jobs.notified.slice(notices).map((n) => n.person)).toEqual([OMAR, OMAR]);
  });
});

describe('archive and followers', () => {
  test('an archived issue is gone for everyone and its history says who archived it', async () => {
    const { w, board } = await setup();
    const issue = await createIssue(w.ctx, person(SARA), board, { title: 'Old' });
    await archiveIssue(w.ctx, person(OMAR), issue.id);
    await refused(editIssue(w.ctx, person(SARA), issue.id, { title: 'New' }), 'No such issue.');
    expect(historyOf(w.ctx, issue.id)[0]).toMatchObject({ kind: 'archived', by: 'Omar' });
    expect((await boardView(w.ctx, person(SARA), board.id)).issues).toHaveLength(0);
  });

  test('an archived issue is listed with who archived it, and comes back as it was; one Linear archived stays', async () => {
    const { w, board, role } = await setup();
    const issue = await createIssue(w.ctx, person(SARA), board, { title: 'Old', status: role('working') });
    await archiveIssue(w.ctx, person(OMAR), issue.id);
    expect(archivedOf(w.ctx, board)).toEqual([
      { id: issue.id, identifier: 'ENG-1', title: 'Old', at: w.clock.now, by: 'Omar', linear: false },
    ]);
    await refused(unarchiveIssue(w.ctx, person(ADA), issue.id), 'No such issue.'); // not on the board
    const back = await unarchiveIssue(w.ctx, person(SARA), 'ENG-1');
    expect([back.archived, back.status]).toEqual([false, role('working')]);
    expect(historyOf(w.ctx, issue.id)[0]).toMatchObject({ kind: 'unarchived', by: 'Sara' });
    expect((await boardView(w.ctx, person(SARA), board.id)).issues.map((i) => i.id)).toEqual([issue.id]);
    expect(archivedOf(w.ctx, board)).toEqual([]);
    const synced = await createIssue(w.ctx, person(SARA), board, { title: 'From Linear' });
    w.ctx.db.update(issues).set({ archived: true }).where(eq(issues.id, synced.id)).run();
    log(w.ctx, synced.id, 'archived', 'linear');
    expect(archivedOf(w.ctx, board)[0]).toMatchObject({ id: synced.id, by: 'Linear', linear: true });
    await refused(unarchiveIssue(w.ctx, person(SARA), synced.id), 'unarchive it in Linear');
  });

  test('search finds words in descriptions and live comments, on the board asked only', async () => {
    const { w, board } = await setup();
    const inBody = await createIssue(w.ctx, person(SARA), board, { title: 'One', body: 'The OAuth callback 500s' });
    const inComment = await createIssue(w.ctx, person(SARA), board, { title: 'Two' });
    const gone = await createIssue(w.ctx, person(SARA), board, { title: 'Three' });
    await createIssue(w.ctx, person(SARA), board, { title: 'Four', body: 'nothing here' });
    await comment(w.ctx, person(OMAR), inComment.id, 'Saw an oauth error too');
    const deleted = await comment(w.ctx, person(SARA), gone.id, 'oauth again');
    await deleteComment(w.ctx, person(SARA), deleted.comment.id);
    expect(w.ctx.issues.search(board.id, 'OAUTH').sort()).toEqual([inBody.id, inComment.id].sort());
    // shorter than the index's three letters: a scan
    expect(w.ctx.issues.search(board.id, 'Au').sort()).toEqual([inBody.id, inComment.id].sort());
    const other = await teamBoard(w, 'OPS');
    expect(w.ctx.issues.search(other.id, 'oauth')).toEqual([]);
  });

  test('its maker and assignee follow it; someone who stopped following stays so', async () => {
    const { w, board } = await setup();
    const issue = await createIssue(w.ctx, person(SARA), board, {
      title: 'Followed',
      assignee: { kind: 'agent', agent: 'omar' },
    });
    expect(followers(w.ctx, issue.id).sort()).toEqual([OMAR, SARA]);
    setSubscribed(w.ctx, person(OMAR), issue.id, false);
    await editIssue(w.ctx, person(SARA), issue.id, { assignee: { kind: 'person', email: OMAR } });
    expect(followers(w.ctx, issue.id)).toEqual([SARA]);
    expect(() => setSubscribed(w.ctx, agentWho('omar', OMAR), issue.id, true)).toThrow('Only people');
  });
});
