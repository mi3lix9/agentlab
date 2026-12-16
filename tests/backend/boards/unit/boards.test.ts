// Boards: who is on them and in what role, private boards, invitations, agent grants capped by their owner's role,
// statuses with each role once, labels, projects, saved views, pipeline settings and people's handles.
import { describe, expect, test } from 'bun:test';
import { actorKey } from '@agentlab/core/docket-model';
import { eq } from 'drizzle-orm';
import {
  answerInvite,
  archiveBoard,
  boardFor,
  createBoard,
  deleteView,
  editBoard,
  invite,
  issueLevel,
  removeMember,
  saveView,
  setGrant,
  setLabels,
  setMember,
  setPipeline,
  setProjects,
  setStatuses,
} from '#tests/backend/support/docket/legacy/boards.ts';
import { boardView, createIssue, dropAgentsOf } from '#tests/backend/support/docket/legacy/issues.ts';
import { statusProblem, tidyStatuses, type StatusInput } from '#backend/src/features/boards/index.ts';
import { history } from '#backend/src/features/issues/index.ts';
import { ADA, OMAR, SARA, agentWho, person, refused, teamBoard, world } from '#tests/backend/support/docket/helpers.ts';
import { clusterOf } from '#tests/backend/support/docket/memory.ts';

// The statuses as a person's change would have them: tidied, or refused with what is wrong.
function checkStatuses(rows: StatusInput[]): StatusInput[] {
  const checked = tidyStatuses(rows);
  const problem = statusProblem(checked);
  if (problem) throw new Error(problem);
  return checked;
}

describe('team boards and their members', () => {
  test('its maker owns it; an owner adds members, a member cannot, and a key is taken once', async () => {
    const w = world();
    const board = await teamBoard(w);
    expect(boardFor(w.ctx, person(SARA), 'eng', 'owner').id).toBe(board.id);
    expect(boardFor(w.ctx, person(OMAR), board.id, 'member').id).toBe(board.id);
    expect(() => boardFor(w.ctx, person(OMAR), board.id, 'owner')).toThrow('Only the board’s owners');
    expect(() => boardFor(w.ctx, person(ADA), board.id, 'viewer')).toThrow('No such board.');
    await refused(setMember(w.ctx, person(OMAR), board.id, ADA, 'viewer'), 'Only the board’s owners');
    expect(() => createBoard(w.ctx, person(OMAR), 'team', 'ENG', 'Again')).toThrow('ENG is taken');
    expect(() => createBoard(w.ctx, person('stranger@example.com'), 'team', 'X', 'X')).toThrow('not one of');
    await refused(
      setMember(w.ctx, person(SARA), board.id, 'stranger@example.com', 'member'),
      'not one of this cluster',
    );
  });

  test('a new member hears of it once; the last owner can neither step down nor leave', async () => {
    const w = world();
    const board = await teamBoard(w);
    expect(w.jobs.notified.map((n) => [n.person, n.kind])).toEqual([[OMAR, 'invite']]);
    await setMember(w.ctx, person(SARA), board.id, OMAR, 'viewer');
    expect(w.jobs.notified).toHaveLength(1);
    await refused(setMember(w.ctx, person(SARA), board.id, SARA, 'member'), 'at least one owner');
    await refused(removeMember(w.ctx, person(SARA), board.id, SARA), 'The last owner can’t leave');
    await setMember(w.ctx, person(SARA), board.id, OMAR, 'owner');
    await removeMember(w.ctx, person(SARA), board.id, SARA);
    expect(() => boardFor(w.ctx, person(SARA), board.id, 'viewer')).toThrow('No such board.');
  });

  test('anyone leaves on their own; only an owner removes someone else', async () => {
    const w = world();
    const board = await teamBoard(w);
    await setMember(w.ctx, person(SARA), board.id, ADA, 'viewer');
    await refused(removeMember(w.ctx, person(OMAR), board.id, ADA), 'Only the board’s owners');
    await removeMember(w.ctx, person(ADA), board.id, ADA);
    expect(() => boardFor(w.ctx, person(ADA), board.id, 'viewer')).toThrow('No such board.');
  });

  test('an owner renames it, changes its key and estimates, and archives it; then nobody sees it', async () => {
    const w = world();
    const board = await teamBoard(w);
    createBoard(w.ctx, person(OMAR), 'team', 'OPS', 'Ops');
    expect(() => editBoard(w.ctx, person(SARA), board.id, { key: 'OPS' })).toThrow('OPS is taken');
    const issue = await createIssue(w.ctx, person(SARA), board, { title: 'Old key' });
    const edited = editBoard(w.ctx, person(SARA), board.id, {
      key: 'CORE',
      name: '  Core   team ',
      estimates: 'linear',
    });
    expect([edited.key, edited.name, edited.estimates]).toEqual(['CORE', 'Core team', 'linear']);
    expect(w.ctx.issues.find('ENG-1')?.id).toBe(issue.id); // the old identifier still leads to it
    expect(w.ctx.issues.find('CORE-1')?.id).toBe(issue.id);
    archiveBoard(w.ctx, person(SARA), 'CORE');
    expect(() => boardFor(w.ctx, person(SARA), 'CORE', 'viewer')).toThrow('No such board.');
  });
});

describe('private boards', () => {
  test('are their person’s alone: no members, no one else reads them', async () => {
    const w = world();
    const mine = createBoard(w.ctx, person(SARA), 'private', 'ME', 'Mine');
    expect(boardFor(w.ctx, person(SARA), 'ME', 'owner').id).toBe(mine.id);
    expect(() => boardFor(w.ctx, person(OMAR), 'ME', 'viewer')).toThrow('No such board.');
    expect(() => boardFor(w.ctx, person(ADA, true), 'ME', 'viewer')).toThrow('No such board.');
    await refused(setMember(w.ctx, person(SARA), 'ME', OMAR, 'member'), 'A private board is yours');
    expect(await invite(w.ctx, mine, OMAR, SARA)).toBe(false);
  });

  test('give their person’s own agents work on them, and nobody else’s', async () => {
    const w = world(
      clusterOf([
        ['sara', SARA],
        ['sara-2', SARA],
        ['omar', OMAR],
      ]),
    );
    const mine = createBoard(w.ctx, person(SARA), 'private', 'ME', 'Mine');
    expect(w.ctx.boards.agentLevel(mine, 'sara')).toBe('work');
    expect(w.ctx.boards.agentLevel(mine, 'sara-2')).toBe('work');
    expect(w.ctx.boards.agentLevel(mine, 'omar')).toBeUndefined();
    expect((await boardView(w.ctx, person(SARA), mine.id)).grants).toEqual([
      { agent: 'sara', owner: SARA, level: 'work' },
      { agent: 'sara-2', owner: SARA, level: 'work' },
    ]);
    const team = createBoard(w.ctx, person(SARA), 'team', 'TEAM', 'Team');
    expect(w.ctx.boards.agentLevel(team, 'sara')).toBeUndefined(); // a team board's grants stay each person’s choice
  });
});

describe('invitations', () => {
  test('someone not on a team board is asked for once; an owner lets them in or not', async () => {
    const w = world();
    const board = await teamBoard(w);
    w.jobs.notified.length = 0;
    expect(await invite(w.ctx, board, ADA, OMAR)).toBe(true);
    expect(await invite(w.ctx, board, ADA, OMAR)).toBe(false);
    expect(await invite(w.ctx, board, OMAR, SARA)).toBe(false); // already on it
    expect(w.jobs.notified.map((n) => [n.person, n.kind])).toEqual([[SARA, 'invite']]);
    await refused(answerInvite(w.ctx, person(OMAR), board.id, ADA, true, 'member'), 'Only the board');
    expect(await answerInvite(w.ctx, person(SARA), board.id, ADA, true, 'viewer')).toBe('Added Ada.');
    expect(boardFor(w.ctx, person(ADA), board.id, 'viewer').id).toBe(board.id);
    await refused(answerInvite(w.ctx, person(SARA), board.id, ADA, false, 'viewer'), 'Nobody asked');
  });

  test('a declined invitation goes away', async () => {
    const w = world();
    const board = await teamBoard(w);
    await invite(w.ctx, board, ADA, OMAR);
    expect(await answerInvite(w.ctx, person(SARA), board.id, ADA, false, 'member')).toBe('Not added.');
    expect(() => boardFor(w.ctx, person(ADA), board.id, 'viewer')).toThrow('No such board.');
    expect(await invite(w.ctx, board, ADA, OMAR)).toBe(true);
  });
});

describe('agent grants', () => {
  test('a person gives only their own agent a board, never above their own role', async () => {
    const w = world();
    const board = await teamBoard(w);
    await refused(setGrant(w.ctx, person(SARA), board.id, 'omar', 'read'), 'only to your own agents');
    expect(await setGrant(w.ctx, person(OMAR), board.id, 'omar', 'work')).toBe('omar works on ENG.');
    expect(w.ctx.boards.agentLevel(board, 'omar')).toBe('work');
    await setMember(w.ctx, person(SARA), board.id, OMAR, 'viewer');
    expect(w.ctx.boards.agentLevel(board, 'omar')).toBe('read'); // capped by the owner's role now
    await refused(setGrant(w.ctx, person(OMAR), board.id, 'omar', 'work'), 'at most read it');
    expect(await setGrant(w.ctx, person(OMAR), board.id, 'omar', 'none')).toBe('omar no longer sees ENG.');
    expect(w.ctx.boards.agentLevel(board, 'omar')).toBeUndefined();
  });

  test('a member who leaves takes their agents’ grants with them', async () => {
    const w = world();
    const board = await teamBoard(w);
    await setGrant(w.ctx, person(OMAR), board.id, 'omar', 'work');
    await removeMember(w.ctx, person(OMAR), board.id, OMAR);
    expect(w.ctx.boards.agentLevel(board, 'omar')).toBeUndefined();
  });

  test('an agent sees an issue assigned to it on a board it was not given, as far as its owner’s role goes', async () => {
    const w = world();
    const board = await teamBoard(w);
    const issue = await createIssue(w.ctx, person(SARA), board, {
      title: 'Fix it',
      assignee: { kind: 'agent', agent: 'omar' },
    });
    const other = await createIssue(w.ctx, person(SARA), board, { title: 'Not omar’s' });
    expect(issueLevel(w.ctx, agentWho('omar', OMAR), issue, board)).toBe('work');
    expect(issueLevel(w.ctx, agentWho('omar', OMAR), other, board)).toBeUndefined();
    expect(issueLevel(w.ctx, agentWho('sara', SARA), other, board)).toBeUndefined(); // sara gave her agent nothing
    await setGrant(w.ctx, person(OMAR), board.id, 'omar', 'read');
    expect(issueLevel(w.ctx, agentWho('omar', OMAR), issue, board)).toBe('work'); // a read grant takes nothing away
    expect(issueLevel(w.ctx, agentWho('omar', OMAR), other, board)).toBe('read');
  });

  test('a member who leaves takes their agents off its issues, and the agents lose them', async () => {
    const w = world();
    const board = await teamBoard(w);
    const issue = await createIssue(w.ctx, person(SARA), board, {
      title: 'Fix it',
      assignee: { kind: 'agent', agent: 'omar' },
    });
    await dropAgentsOf(w.ctx, person(OMAR), await removeMember(w.ctx, person(OMAR), board.id, OMAR), OMAR);
    expect(w.ctx.issues.get(issue.id).assignee).toBeNull();
    expect(issueLevel(w.ctx, agentWho('omar', OMAR), w.ctx.issues.get(issue.id), board)).toBeUndefined();
  });
});

describe('statuses', () => {
  const six = [
    { name: 'Backlog', type: 'backlog', color: '#bec2c8', role: 'backlog' },
    { name: 'Todo', type: 'unstarted', color: '#e2e2e2', role: 'ready' },
    { name: 'Doing', type: 'started', color: '#f2c94c', role: 'working' },
    { name: 'Review', type: 'started', color: '#0f783c', role: 'review' },
    { name: 'Done', type: 'completed', color: '#5e6ad2', role: 'done' },
    { name: 'Canceled', type: 'canceled', color: '#95a2b3', role: 'canceled' },
  ] as const;

  test('each role once, on a status of its type, with unique names', () => {
    expect(checkStatuses([...six]).map((s) => s.name)).toEqual(six.map((s) => s.name));
    expect(() => checkStatuses(six.map((s) => (s.role === 'ready' ? { ...s, role: null } : s)))).toThrow(
      'One status must be where the agent picks up.',
    );
    expect(() => checkStatuses(six.map((s) => (s.role === 'done' ? { ...s, type: 'started' } : s)))).toThrow(
      'a started status can’t be where done work goes',
    );
    expect(() => checkStatuses([...six, { name: 'done', type: 'completed', color: '#000000' }])).toThrow(
      'Two statuses share a name.',
    );
    expect(() => checkStatuses([...six, { name: '  ', type: 'started', color: '#000000' }])).toThrow('needs a name');
  });

  test('a removed status moves its issues to the status with its role (else its type), in the history', async () => {
    const w = world();
    const board = await teamBoard(w);
    const before = w.ctx.boards.statuses(board.id);
    const working = before.find((s) => s.role === 'working');
    const issue = await createIssue(w.ctx, person(SARA), board, { title: 'Moving', status: working?.id });
    const kept = before.filter((s) => s.role !== 'working').map((s) => ({ ...s }));
    setStatuses(w.ctx, person(SARA), board.id, [
      ...kept,
      { name: 'In progress', type: 'started', color: '#f2c94c', role: 'working' },
    ]);
    const now = w.ctx.boards.statuses(board.id);
    expect(now.map((s) => s.name)).toEqual(['Backlog', 'Ready', 'Review', 'In progress', 'Done', 'Canceled']);
    expect(w.ctx.issues.get(issue.id).status).toBe(now.find((s) => s.role === 'working')?.id ?? '');
    const moves = w.ctx.db.select().from(history).where(eq(history.issue, issue.id)).all();
    expect(moves.filter((h) => h.kind === 'moved').map((h) => h.cause)).toEqual(['board']);
    expect(() => {
      setStatuses(w.ctx, person(OMAR), board.id, kept);
    }).toThrow('Only the board’s owners');
  });
});

describe('labels, projects, views and settings', () => {
  test('labels are unique by name; projects by name, and a removed one leaves its issues without one', async () => {
    const w = world();
    const board = await teamBoard(w);
    setLabels(w.ctx, person(OMAR), board.id, [
      { name: 'bug', color: '#ff0000' },
      { name: ' Bug ', color: '#00ff00' },
      { name: 'ux', color: '#0000ff' },
    ]);
    expect(w.ctx.boards.labels(board.id)).toEqual([
      { name: 'bug', color: '#ff0000' },
      { name: 'ux', color: '#0000ff' },
    ]);
    const twice = [
      { name: 'App', repo: 'a/app' },
      { name: 'app', repo: 'a/b' },
    ];
    expect(() => {
      setProjects(w.ctx, person(OMAR), board.id, twice);
    }).toThrow('Two projects share a name.');
    setProjects(w.ctx, person(OMAR), board.id, [{ name: 'App', repo: 'acme/app' }]);
    const app = w.ctx.boards.projects(board.id)[0];
    const issue = await createIssue(w.ctx, person(SARA), board, { title: 'In app', project: 'app' });
    expect(issue.project).toBe(app?.id ?? '');
    setProjects(w.ctx, person(OMAR), board.id, []);
    expect(w.ctx.issues.get(issue.id).project).toBe('');
  });

  test('a view is its maker’s unless shared; viewers keep theirs to themselves', async () => {
    const w = world();
    const board = await teamBoard(w);
    await setMember(w.ctx, person(SARA), board.id, ADA, 'viewer');
    const view = {
      name: 'Mine',
      filters: { label: 'bug' },
      group: 'status',
      sort: 'priority',
      layout: 'list' as const,
    };
    saveView(w.ctx, person(OMAR), board.id, view);
    saveView(w.ctx, person(OMAR), board.id, { ...view, name: 'Team', shared: true });
    expect(() => {
      saveView(w.ctx, person(ADA), board.id, { ...view, shared: true });
    }).toThrow('Viewers keep');
    expect(w.ctx.boards.views(board.id, SARA).map((v) => v.name)).toEqual(['Team']);
    expect(w.ctx.boards.views(board.id, OMAR).map((v) => v.name)).toEqual(['Mine', 'Team']);
    const mine = w.ctx.boards.views(board.id, OMAR).find((v) => v.name === 'Mine');
    expect(() => {
      deleteView(w.ctx, person(SARA), board.id, mine?.id ?? '');
    }).toThrow('No such view.');
    const team = w.ctx.boards.views(board.id, OMAR).find((v) => v.name === 'Team');
    // a viewer changes no shared view; a member changes it but only its maker or an owner stops sharing it
    expect(() => {
      saveView(w.ctx, person(ADA), board.id, { ...view, id: team?.id, name: 'Hidden' });
    }).toThrow('not change its shared views');
    await setMember(w.ctx, person(SARA), board.id, ADA, 'member');
    expect(() => {
      saveView(w.ctx, person(ADA), board.id, { ...view, id: team?.id, name: 'Hidden' });
    }).toThrow('Only its maker or a board owner');
    saveView(w.ctx, person(ADA), board.id, { ...view, id: team?.id, name: 'Team', shared: true, sort: 'updated' });
    expect(w.ctx.boards.views(board.id, SARA).map((v) => [v.name, v.sort])).toEqual([['Team', 'updated']]);
    deleteView(w.ctx, person(SARA), board.id, team?.id ?? ''); // a board owner removes a shared one
    expect(w.ctx.boards.views(board.id, OMAR).map((v) => v.name)).toEqual(['Mine']);
  });

  test('a new board runs three issues at once per agent', async () => {
    const w = world();
    expect((await teamBoard(w)).pipeline.wip).toBe(3);
  });

  test('pipeline settings keep what was not given and only owners change them', async () => {
    const w = world();
    const board = await teamBoard(w);
    const set = await setPipeline(w.ctx, person(SARA), board.id, { merge: 'never', wip: 2, plans: undefined });
    expect(set).toMatchObject({ on: true, start: 'auto', plans: 'risky', merge: 'never', wip: 2, rounds: 3 });
    await refused(setPipeline(w.ctx, person(OMAR), board.id, { on: false }), 'Only the board’s owners');
  });
});

describe('a board as its viewer sees it', () => {
  test('owners get the people they can add; everyone gets themselves, their agents, and whose each assignee is', async () => {
    const w = world();
    const board = await teamBoard(w);
    const forSara = await boardView(w.ctx, person(SARA), board.id);
    expect(forSara.people.map((p) => p.email)).toEqual([ADA]); // the cluster's people not on it
    expect(forSara.me).toMatchObject({ email: SARA, agents: ['sara'] });
    expect(forSara.assignable.map((a) => [actorKey(a.assignee), a.owner])).toEqual([
      [`person:${OMAR}`, OMAR],
      ['agent:omar', OMAR],
      [`person:${SARA}`, SARA],
      ['agent:sara', SARA],
    ]);
    const forOmar = await boardView(w.ctx, person(OMAR), board.id);
    expect(forOmar.people).toEqual([]); // a member adds no one
    expect(forOmar.me.agents).toEqual(['omar']);
  });

  test('its owner gets the repositories in their own agents’ workspaces, as each agent sent them', async () => {
    const w = world();
    const board = await teamBoard(w);
    w.ctx.companions.setCompanions(
      'sara',
      [],
      [],
      [
        { folder: 'web', github: 'acme/web' },
        { folder: 'notes', github: '' },
      ],
    );
    w.ctx.companions.setCompanions('omar', [], [], [{ folder: 'secret', github: 'omar/secret' }]);
    const shown = await boardView(w.ctx, person(SARA), board.id);
    expect(shown.repos).toEqual([
      { agent: 'sara', folder: 'notes', github: '' },
      { agent: 'sara', folder: 'web', github: 'acme/web' },
    ]);
    expect(shown.repoFolder).toBe('');
    await setPipeline(w.ctx, person(SARA), board.id, { repo: 'Acme/Web' });
    expect((await boardView(w.ctx, person(SARA), board.id)).repoFolder).toBe('web');
    expect((await boardView(w.ctx, person(OMAR), board.id)).repos).toEqual([]); // a member sets no repository
  });

  test('the calls about its issues that failed or wait on another try, and none of another board’s', async () => {
    const w = world();
    const board = await teamBoard(w);
    const other = createBoard(w.ctx, person(SARA), 'private', 'MINE', 'Mine');
    const here = await createIssue(w.ctx, person(SARA), board, { title: 'Here' });
    const there = await createIssue(w.ctx, person(SARA), other, { title: 'There' });
    const job = (id: string, state: 'failed' | 'retrying', createdAt: number) => ({
      queue: 'docket',
      id,
      name: 'dispatch',
      title: 'Start sara’s work',
      state,
      attempt: 2,
      attempts: 8,
      nextTryAt: null,
      failedReason: 'sara isn’t reachable right now',
      progress: null,
      createdAt,
      finishedAt: null,
    });
    w.jobs.failed.push(
      { view: job('a', 'failed', 1), issue: here.id, agent: 'sara', person: '', data: undefined },
      { view: job('b', 'retrying', 2), issue: here.id, agent: 'sara', person: '', data: undefined },
      { view: job('c', 'failed', 3), issue: there.id, agent: 'sara', person: '', data: undefined },
    );
    const shown = await boardView(w.ctx, person(SARA), board.id);
    expect(shown.jobs.map((j) => [j.issue, j.job.id])).toEqual([
      [here.id, 'b'],
      [here.id, 'a'],
    ]);
  });
});
