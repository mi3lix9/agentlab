// Agents never start a closed issue or one an open issue blocks (it waits, "Waiting on ENG-2", and goes on when the
// blocker closes); and a board's auto pickup hands its Ready issues that nobody else has to its default agent.
import { describe, expect, test } from 'bun:test';
import { setPipeline } from '#tests/backend/support/docket/legacy/boards.ts';
import {
  card,
  createIssue,
  editIssue,
  historyOf,
  moveIssue,
  relate,
  saveLink,
} from '#tests/backend/support/docket/legacy/issues.ts';
import { pickUp, report, runOf, start, stop } from '#tests/backend/support/docket/runs.ts';
import { OMAR, SARA, person, refused, teamBoard, world } from '#tests/backend/support/docket/helpers.ts';

const SARAS = { kind: 'agent', agent: 'sara' } as const;

async function setup(pipeline: Parameters<typeof setPipeline>[3] = {}) {
  const w = world();
  const made = await teamBoard(w);
  const board = {
    ...made,
    pipeline: await setPipeline(w.ctx, person(SARA), made.id, { repo: 'acme/app', ...pipeline }),
  };
  const statuses = w.ctx.boards.statuses(made.id);
  const role = (r: string) => statuses.find((s) => s.role === r)?.id ?? '';
  return { w, board, role };
}

describe('blocked and closed issues', () => {
  test('an issue an open issue blocks waits in Ready, says on what, and starts when that one closes', async () => {
    const { w, board, role } = await setup();
    const blocker = await createIssue(w.ctx, person(SARA), board, { title: 'Schema first' });
    const blocked = await createIssue(w.ctx, person(SARA), board, { title: 'Then the API', assignee: SARAS });
    await relate(w.ctx, person(SARA), blocked.id, 'blocked_by', blocker.id);
    await moveIssue(w.ctx, person(SARA), blocked.id, role('ready'));
    expect(w.jobs.calls('startRun')).toEqual([]);
    expect(w.ctx.issues.get(blocked.id).start).toMatchObject({ state: 'blocked', why: 'Waiting on ENG-1' });
    expect(card(w.ctx, w.ctx.issues.get(blocked.id), board, SARA)).toMatchObject({
      blocked: true,
      waitingOn: ['ENG-1'],
      note: 'Waiting on ENG-1',
    });
    await refused(start(w.ctx, person(SARA), w.ctx.issues.get(blocked.id), board), 'Waiting on ENG-1');
    await moveIssue(w.ctx, person(SARA), blocker.id, role('done'));
    expect(w.jobs.calls('startRun').map((c) => c.issue)).toEqual([blocked.id]);
    expect(w.ctx.issues.get(blocked.id).start).toBeNull();
  });

  test('a closed issue never starts, even on its owner’s Start', async () => {
    const { w, board, role } = await setup();
    const done = await createIssue(w.ctx, person(SARA), board, { title: 'Shipped', assignee: SARAS });
    await moveIssue(w.ctx, person(SARA), done.id, role('done'));
    await refused(start(w.ctx, person(SARA), w.ctx.issues.get(done.id), board), 'It is closed');
    expect(w.jobs.calls('startRun')).toEqual([]);
  });
});

describe('auto pickup', () => {
  // an issue made in Ready; assignee null: nobody's (a person's new issue is theirs otherwise)
  async function ready(
    w: ReturnType<typeof world>,
    board: Awaited<ReturnType<typeof setup>>['board'],
    role: (r: string) => string,
    title: string,
    fields: Parameters<typeof createIssue>[3] extends infer F ? Partial<F> : never = {},
  ) {
    w.tick();
    const made = await createIssue(w.ctx, person(SARA), board, { title, status: role('ready'), ...fields });
    if (fields.assignee === null) await editIssue(w.ctx, person(SARA), made.id, { assignee: null });
    return w.ctx.issues.get(made.id);
  }

  test('does nothing while it is off', async () => {
    const { w, board, role } = await setup();
    const issue = await ready(w, board, role, 'Mine', { assignee: null });
    await pickUp(w.ctx, board.id);
    expect(w.ctx.issues.get(issue.id).assignee).toBeNull();
    expect(w.jobs.calls('startRun')).toEqual([]);
  });

  test('picks Ready issues that are unassigned or the agent owner’s, urgent first, then in Ready’s order', async () => {
    const { w, board, role } = await setup({ wip: 4 });
    const low = await ready(w, board, role, 'Low, old', { assignee: null, priority: 4 });
    const urgent = await ready(w, board, role, 'Urgent, mine', { priority: 1 }); // made by sara: hers
    const none = await ready(w, board, role, 'No priority', { assignee: null });
    const first = await ready(w, board, role, 'No priority, put first', { assignee: null });
    await moveIssue(w.ctx, person(SARA), first.id, role('ready'), none.id);
    await setPipeline(w.ctx, person(SARA), board.id, { autoPickup: true });
    await pickUp(w.ctx, board.id);
    expect(w.jobs.calls('startRun').map((c) => c.issue)).toEqual([urgent.id, low.id, first.id, none.id]);
    for (const i of [urgent, low, none, first]) expect(w.ctx.issues.get(i.id).assignee).toEqual(SARAS);
    expect(historyOf(w.ctx, low.id).find((h) => h.kind === 'picked')?.detail).toBe('Picked up by sara from Ready');
  });

  test('never another person’s (Linear’s too), a blocked one or a closed one', async () => {
    const { w, board, role } = await setup({ wip: 5 });
    const omars = await ready(w, board, role, 'Omar’s', { assignee: { kind: 'person', email: OMAR } });
    const linears = await ready(w, board, role, 'Jordan’s in Linear', { assignee: null });
    saveLink(w.ctx, linears.id, { linearAssignee: { id: 'u-b', name: 'Jordan', email: 'jordan@x', avatar: '' } });
    const blocker = await createIssue(w.ctx, person(SARA), board, { title: 'Blocker' });
    const blocked = await ready(w, board, role, 'Blocked', { assignee: null });
    await relate(w.ctx, person(SARA), blocker.id, 'blocks', blocked.id);
    const done = await createIssue(w.ctx, person(SARA), board, { title: 'Done', assignee: null });
    await moveIssue(w.ctx, person(SARA), done.id, role('done'));
    await setPipeline(w.ctx, person(SARA), board.id, { autoPickup: true });
    await pickUp(w.ctx, board.id);
    expect(w.jobs.calls('startRun')).toEqual([]);
    for (const i of [omars, linears, blocked, done]) expect(w.ctx.issues.get(i.id).assignee?.kind).not.toBe('agent');
    await moveIssue(w.ctx, person(SARA), blocker.id, role('done')); // the blocked one is free now
    expect(w.jobs.calls('startRun').map((c) => c.issue)).toEqual([blocked.id]);
  });

  test('keeps to Runs at once: the next starts when a run ends', async () => {
    const { w, board, role } = await setup({ wip: 1 });
    const first = await ready(w, board, role, 'First', { assignee: null });
    const second = await ready(w, board, role, 'Second', { assignee: null });
    await setPipeline(w.ctx, person(SARA), board.id, { autoPickup: true });
    await pickUp(w.ctx, board.id);
    expect(w.jobs.calls('startRun').map((c) => c.issue)).toEqual([first.id]);
    expect(w.ctx.issues.get(second.id).assignee).toBeNull();
    const runId = runOf(w.ctx, w.ctx.issues.get(first.id))?.id ?? '';
    w.tick();
    await report(w.ctx, 'sara', { runId, stage: 'failed', atMs: w.clock.now, detail: 'gave up' });
    expect(w.jobs.calls('startRun').map((c) => c.issue)).toEqual([first.id, second.id]);
  });

  test('one taken back (off the agent, or out of Ready) is not picked again until it comes back to Ready', async () => {
    const { w, board, role } = await setup({ wip: 1 });
    const issue = await ready(w, board, role, 'Pulled back', { assignee: null });
    await setPipeline(w.ctx, person(SARA), board.id, { autoPickup: true });
    await pickUp(w.ctx, board.id);
    w.tick();
    await stop(w.ctx, person(SARA), w.ctx.issues.get(issue.id));
    await moveIssue(w.ctx, person(SARA), issue.id, role('ready')); // the run's Working status back to Ready
    w.tick();
    await editIssue(w.ctx, person(SARA), issue.id, { assignee: null });
    await pickUp(w.ctx, board.id);
    expect(w.ctx.issues.get(issue.id).assignee).toBeNull();
    w.tick();
    await moveIssue(w.ctx, person(SARA), issue.id, role('backlog'));
    w.tick();
    await moveIssue(w.ctx, person(SARA), issue.id, role('ready'));
    expect(w.ctx.issues.get(issue.id).assignee).toEqual(SARAS);
  });

  test('the default agent is one of its setter’s own', async () => {
    const { w, board } = await setup();
    await refused(setPipeline(w.ctx, person(SARA), board.id, { agent: 'omar' }), 'your own agents');
    expect((await setPipeline(w.ctx, person(SARA), board.id, { autoPickup: true })).agent).toBe('sara');
  });
});
