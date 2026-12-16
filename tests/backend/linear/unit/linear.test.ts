// A board's optional Linear sync against an in-memory Linear: the owner's key kept 0600 (never in a job), the team
// picked, statuses following its workflow, pulls that make and update issues and bring comments, pushes that make and
// update Linear's, and both sides changing one issue settled by the newer change, said in its history.
import { describe, expect, test } from 'bun:test';
import { NetworkLinearError } from '@linear/sdk';
import { eq } from 'drizzle-orm';
import { Effect } from 'effect';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { setGrant } from '#tests/backend/support/docket/legacy/boards.ts';
import type { StatusRow } from '#backend/src/features/boards/index.ts';
import {
  comment,
  commentsOf,
  deleteComment,
  editComment,
  resolveThread,
  shareComment,
} from '#tests/backend/support/docket/legacy/comments.ts';
import { createIssue, editIssue, historyOf, saveLink } from '#tests/backend/support/docket/legacy/issues.ts';
import { issues } from '#backend/src/features/issues/index.ts';
import { LinearUnreachable } from '#backend/src/features/linear/index.ts';
import type { LinearCommentRow } from '#backend/src/features/linear/utils/types.ts';
import { linearStateOf, statusFor } from '#backend/src/features/linear/utils/states.ts';
import { OMAR, SARA, agentWho, person, refused } from '#tests/backend/support/docket/helpers.ts';
import {
  ME,
  STATES,
  TEAM,
  boardOf,
  changeInLinear,
  connected,
  findLinear,
  importBoard,
  pull,
  push,
  repair,
  runImport,
  setKey,
  setSettings,
  setup,
  teamsFor,
  unreachable,
} from '#tests/backend/support/docket/linear-fake.ts';

describe('connecting', () => {
  test('the owner’s key is checked, kept 0600 in the service’s secrets, and removed on request', async () => {
    const { w, deps, board, linear } = await setup();
    await refused(setKey(w.ctx, deps, person(OMAR), board, 'lin_api_good'), 'Only the board’s owners');
    await refused(setKey(w.ctx, deps, person(SARA), board, 'lin_api_bad'), 'Linear did not take');
    expect(await setKey(w.ctx, deps, person(SARA), board, 'lin_api_good')).toBe('Linear connected: pick a team.');
    const file = join(deps.secrets, 'linear', `${board}.key`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(boardOf(w, board).linear).toMatchObject({ state: 'setup', teams: [TEAM] });
    const wrongTeam = { on: true, team: 'nope', label: '', comments: true };
    await refused(setSettings(w.ctx, deps, person(SARA), board, wrongTeam), 'Pick one of the key’s teams.');
    expect(
      await setSettings(w.ctx, deps, person(SARA), board, { on: true, team: 'LIN', label: '', comments: true }),
    ).toBe('Syncing with Linear team.');
    expect(w.jobs.scheduled.get(board)).toBe(true);
    expect(w.ctx.boards.syncedBoards()).toEqual([board]);
    expect(await setKey(w.ctx, deps, person(SARA), board, '')).toBe('Linear key removed; the board stays as it is.');
    expect(w.jobs.scheduled.get(board)).toBe(false);
    expect(w.ctx.boards.syncedBoards()).toEqual([]);
    expect(linear.keys.every((k) => k.startsWith('lin_api_'))).toBe(true);
  });

  test('the statuses follow the team’s workflow, each role on the first state of its type, Duplicate a canceled one', async () => {
    const { w, board } = await connected();
    const statuses = w.ctx.boards.statuses(board);
    expect(statuses.map((s) => [s.name, s.type, s.role, s.linear])).toEqual([
      ['Backlog', 'backlog', 'backlog', 's-backlog'],
      ['Todo', 'unstarted', 'ready', 's-todo'],
      ['In Progress', 'started', 'working', 's-doing'],
      ['In Review', 'started', 'review', 's-review'],
      ['Done', 'completed', 'done', 's-done'],
      ['Canceled', 'canceled', 'canceled', 's-canceled'],
      ['Duplicate', 'canceled', null, 's-duplicate'],
    ]);
  });
});

describe('importing a board from Linear', () => {
  const IMPORT = { key: 'lin_api_good', team: 'team-1', kind: 'team' as const, name: 'Linear team' };

  test('a key not kept yet lists its teams with their counts; a bad key, Linear down or no team say so plainly', async () => {
    const { deps, linear } = await setup();
    expect(await teamsFor(deps, 'lin_api_good')).toEqual([{ ...TEAM, issues: 3 }]);
    await refused(teamsFor(deps, 'lin_api_bad'), 'Linear did not accept that key.');
    await refused(teamsFor(deps, 'lin_api_down'), 'Linear is not answering right now.');
    linear.teamList = [];
    await refused(teamsFor(deps, 'lin_api_good'), 'That key sees no Linear team.');
  });

  test('makes the board as the settings would: key kept, sync on, the team’s workflow, then the import job', async () => {
    const { w, deps } = await setup();
    const { board, job } = await importBoard(w.ctx, deps, person(SARA), IMPORT);
    expect(board).toMatchObject({ key: 'LIN', name: 'Linear team', kind: 'team', owner: SARA });
    expect(board.linear).toMatchObject({ on: true, team: 'team-1', label: '', comments: true, state: 'ok' });
    expect(statSync(join(deps.secrets, 'linear', `${board.id}.key`)).mode & 0o777).toBe(0o600);
    expect(w.ctx.boards.statuses(board.id).map((s) => s.linear)).toEqual(STATES.map((s) => s.id));
    // no schedule until the import's own pull is done; the job knows only the board and whom it is for
    expect(w.jobs.scheduled.get(board.id)).toBe(false);
    expect(job).toBe(`import-${board.id}`);
    expect(w.jobs.imports).toEqual([{ board: board.id, person: SARA }]);
    expect(JSON.stringify(w.jobs.imports)).not.toContain('lin_api');

    const mine = await importBoard(w.ctx, deps, person(SARA), { ...IMPORT, kind: 'private', name: 'Mine' });
    expect(mine.board).toMatchObject({ key: 'LIN2', kind: 'private' }); // LIN is taken
    expect(w.ctx.boards.agentLevel(mine.board, 'sara')).toBe('work'); // a private import is hers: her agent works on it
    expect(w.ctx.boards.agentLevel(mine.board, 'omar')).toBeUndefined();
    expect(w.ctx.boards.agentLevel(board, 'sara')).toBeUndefined(); // a team import's grants stay her choice
    await refused(importBoard(w.ctx, deps, person(SARA), { ...IMPORT, team: 'nope' }), 'does not see this team');
    await refused(importBoard(w.ctx, deps, person(SARA), { ...IMPORT, key: 'lin_api_bad' }), 'did not accept');
    expect(w.ctx.boards.find('LIN3')).toBeUndefined(); // a refused import makes no board
  });

  test('the import pulls the whole team, not the last 90 days, saying how far it got, then starts the sync', async () => {
    const { w, deps, linear } = await setup();
    linear.add({ title: 'Old', updatedAt: '2025-01-01T00:00:00Z' });
    linear.add({ title: 'Older', updatedAt: '2024-06-01T00:00:00Z' });
    linear.add({ title: 'New' });
    const { board } = await importBoard(w.ctx, deps, person(SARA), IMPORT);
    const said: [number, number][] = [];
    const n = await runImport(w.ctx, deps, board.id, false, (done, total) => {
      said.push([done, total]);
      return Promise.resolve();
    });
    expect(n).toBe(3);
    expect(said).toEqual([
      [0, 3],
      [1, 3],
      [2, 3],
      [3, 3],
    ]);
    expect(
      w.ctx.db
        .select()
        .from(issues)
        .where(eq(issues.board, board.id))
        .all()
        .map((i) => i.title),
    ).toEqual(['Older', 'Old', 'New']);
    expect(w.jobs.scheduled.get(board.id)).toBe(true);
  });

  test('a failed try says why plainly; the sync starts only after the last one', async () => {
    const { w, deps, linear } = await setup();
    const { board } = await importBoard(w.ctx, deps, person(SARA), IMPORT);
    linear.issuesSince = () => Effect.fail(unreachable(new NetworkLinearError({ message: 'fetch failed' }, [])));
    const none = () => Promise.resolve();
    await refused(runImport(w.ctx, deps, board.id, false, none), 'Linear is not answering right now.');
    expect(w.jobs.scheduled.get(board.id)).toBe(false);
    await refused(runImport(w.ctx, deps, board.id, true, none), 'Linear is not answering right now.');
    expect(w.jobs.scheduled.get(board.id)).toBe(true);
  });
});

describe('pulling', () => {
  test('Linear’s issues of the team and label become Docket’s, with their comments; changes follow', async () => {
    const { w, deps, linear, board } = await connected();
    linear.add({
      title: 'From Linear',
      description: 'Body',
      priority: 2,
      estimate: 3,
      labels: ['agent', 'bug'],
      stateId: 's-doing',
      stateType: 'started',
      comments: [
        {
          id: 'lc-1',
          body: 'Old note',
          createdAt: '2026-11-01T00:00:00Z',
          parentId: '',
          userName: 'Kim',
          userEmail: '',
          reactions: [],
          resolvedAt: '',
          resolvedByName: '',
          resolvedByEmail: '',
        },
      ],
    });
    linear.add({ labels: ['other'] }); // not the board's label
    expect(await pull(w.ctx, deps, board)).toBe(1);
    const statuses = w.ctx.boards.statuses(board);
    const issue = w.ctx.issues.get(findLinear(w, 'lin-1'));
    expect(issue).toMatchObject({
      title: 'From Linear',
      body: 'Body',
      priority: 2,
      estimate: 3,
      labels: ['bug'],
      status: statuses.find((s) => s.linear === 's-doing')?.id,
      linearKey: 'LIN-1',
      creator: { kind: 'person', email: SARA },
    });
    expect(commentsOf(w.ctx, issue.id).map((c) => [c.authorName, c.body, c.linear])).toEqual([
      ['Kim', 'Old note', true],
    ]);
    changeInLinear(linear, 'lin-1', { title: 'Renamed in Linear' });
    expect(await pull(w.ctx, deps, board)).toBe(1);
    expect(w.ctx.issues.get(issue.id).title).toBe('Renamed in Linear');
    expect(historyOf(w.ctx, issue.id)[0]).toMatchObject({ by: 'Linear', kind: 'edited', detail: 'title' });
    expect(await pull(w.ctx, deps, board)).toBe(0); // nothing new since
    expect(boardOf(w, board).linear.state).toBe('ok');
  });

  test('a failing pull marks the board and the job fails with Linear’s reason', async () => {
    const { w, deps, linear, board } = await connected();
    linear.issuesSince = () =>
      Effect.fail(new LinearUnreachable({ message: 'Rate limited', detail: 'Error: Rate limited' }));
    await refused(pull(w.ctx, deps, board), 'Rate limited');
    expect(boardOf(w, board).linear).toMatchObject({ state: 'error', note: 'Error: Rate limited' });
  });
});

describe('pushing', () => {
  test('every issue of a synced board is made there; edits and people’s comments follow', async () => {
    const { w, deps, linear, board } = await connected();
    const made = await createIssue(w.ctx, person(SARA), boardOf(w, board), {
      title: 'Ours',
      labels: ['bug'],
    });
    expect(w.jobs.pushed).toEqual([{ board, issue: made.id }]);
    expect(w.ctx.issues.get(made.id).linearSync.state).toBe('pending');
    await push(w.ctx, deps, board, made.id);
    const remote = [...linear.issues.values()].at(-1);
    expect(remote).toMatchObject({ title: 'Ours', labels: ['bug', 'agent'], stateId: 's-backlog' });
    expect(w.ctx.issues.get(made.id)).toMatchObject({ linearKey: remote?.identifier, linearSync: { state: 'ok' } });
    await editIssue(w.ctx, person(SARA), made.id, { title: 'Ours, renamed' });
    await comment(w.ctx, person(OMAR), made.id, 'A person’s note');
    await push(w.ctx, deps, board, made.id);
    expect(linear.issues.get(remote?.id ?? '')).toMatchObject({ title: 'Ours, renamed' });
    expect(linear.issues.get(remote?.id ?? '')?.comments.map((c) => c.body)).toEqual(['**Omar:** A person’s note']);
    const second = await createIssue(w.ctx, person(OMAR), boardOf(w, board), { title: 'A member’s' });
    await push(w.ctx, deps, board, second.id);
    expect([...linear.issues.values()].some((i) => i.title === 'A member’s')).toBe(true);
  });

  test('an edit made while a push is in flight stays pending, to be pushed next', async () => {
    const { w, deps, linear, board } = await connected();
    const made = await createIssue(w.ctx, person(SARA), boardOf(w, board), { title: 'Ours' });
    await push(w.ctx, deps, board, made.id);
    const update = linear.updateIssue.bind(linear);
    linear.updateIssue = (id, input) =>
      update(id, input).pipe(
        Effect.tap(() => Effect.promise(() => editIssue(w.ctx, person(SARA), made.id, { title: 'Newer' }))),
      );
    await editIssue(w.ctx, person(SARA), made.id, { title: 'Older' });
    await push(w.ctx, deps, board, made.id);
    expect(w.ctx.issues.get(made.id)).toMatchObject({ title: 'Newer', linearSync: { state: 'pending' } });
    linear.updateIssue = update;
    await push(w.ctx, deps, board, made.id);
    expect(linear.issues.get(w.ctx.issues.get(made.id).linearId)).toMatchObject({ title: 'Newer' });
    expect(w.ctx.issues.get(made.id).linearSync).toEqual({ state: 'ok', note: '' });
  });

  test('the re-sync makes in Linear the issues of a synced board that it lacks, and not an archived one', async () => {
    const { w, deps, board } = await connected();
    const left = await createIssue(w.ctx, person(SARA), boardOf(w, board), { title: 'Left behind' });
    const old = await createIssue(w.ctx, person(SARA), boardOf(w, board), { title: 'Archived' });
    saveLink(w.ctx, left.id, { linearSync: { state: '', note: '' } });
    w.ctx.db.update(issues).set({ archived: true }).where(eq(issues.id, old.id)).run();
    w.jobs.pushed.length = 0;
    await repair(w.ctx, deps, board);
    expect(w.jobs.pushed).toEqual([{ board, issue: left.id }]);
    expect(w.ctx.issues.get(left.id).linearSync.state).toBe('pending');
  });

  test('an edited or deleted comment follows to Linear; an agent’s goes only when its owner shares it', async () => {
    const { w, deps, linear, board } = await connected();
    await setGrant(w.ctx, person(OMAR), board, 'omar', 'read');
    const made = await createIssue(w.ctx, person(SARA), boardOf(w, board), { title: 'Ours' });
    await push(w.ctx, deps, board, made.id);
    const remote = () => [...linear.issues.values()].at(-1)?.comments.map((c) => c.body);
    const note = await comment(w.ctx, person(OMAR), made.id, 'First words');
    const agents = await comment(w.ctx, agentWho('omar', OMAR), made.id, 'The agent’s view');
    await push(w.ctx, deps, board, made.id);
    expect(remote()).toEqual(['**Omar:** First words']);
    await editComment(w.ctx, person(OMAR), note.comment.id, 'Better words');
    await push(w.ctx, deps, board, made.id);
    expect(remote()).toEqual(['**Omar:** Better words']);
    await refused(shareComment(w.ctx, person(SARA), agents.comment.id), 'Only the agent’s owner');
    await shareComment(w.ctx, person(OMAR), agents.comment.id);
    await refused(shareComment(w.ctx, person(OMAR), agents.comment.id), 'already in Linear');
    await push(w.ctx, deps, board, made.id);
    expect(remote()).toEqual(['**Omar:** Better words', '**omar:** The agent’s view']);
    await deleteComment(w.ctx, person(OMAR), note.comment.id);
    await push(w.ctx, deps, board, made.id);
    expect(remote()).toEqual(['**omar:** The agent’s view']);
  });

  test('a thread resolved or opened again here follows to Linear, once', async () => {
    const { w, deps, linear, board } = await connected();
    await setGrant(w.ctx, person(OMAR), board, 'omar', 'read');
    const made = await createIssue(w.ctx, person(SARA), boardOf(w, board), { title: 'Ours' });
    await push(w.ctx, deps, board, made.id);
    const note = await comment(w.ctx, person(OMAR), made.id, 'Settle this');
    await push(w.ctx, deps, board, made.id);
    const remote = () => [...linear.issues.values()].at(-1)?.comments[0];
    const linearId = remote()?.id ?? '';
    w.jobs.pushed.length = 0;
    await resolveThread(w.ctx, person(OMAR), note.comment.id, true);
    expect(w.jobs.pushed).toEqual([{ board, issue: made.id }]);
    await push(w.ctx, deps, board, made.id);
    expect(remote()).toMatchObject({ resolvedByEmail: 'sara@work.example' }); // the key's user in Linear
    await push(w.ctx, deps, board, made.id);
    expect(linear.calls.filter((c) => c.includes('resolveComment'))).toEqual([`resolveComment ${linearId}`]);
    await resolveThread(w.ctx, person(OMAR), note.comment.id, false);
    await push(w.ctx, deps, board, made.id);
    expect(remote()?.resolvedAt).toBe('');
    expect(linear.calls.at(-1)).toBe(`unresolveComment ${linearId}`);
    // an agent's thread Linear lacks stays here
    const agents = await comment(w.ctx, agentWho('omar', OMAR), made.id, 'The agent’s view');
    w.jobs.pushed.length = 0;
    await resolveThread(w.ctx, person(OMAR), agents.comment.id, true);
    expect(w.jobs.pushed).toEqual([]);
  });

  test('a thread resolved or opened again in Linear follows here; one changed here keeps its change until pushed', async () => {
    const { w, deps, linear, board } = await connected();
    const said = (id: string, parentId: string, fields: Partial<LinearCommentRow> = {}): LinearCommentRow => ({
      id,
      body: `Words of ${id}`,
      createdAt: '2026-12-01T00:00:00Z',
      parentId,
      userName: 'Kim',
      userEmail: '',
      reactions: [],
      resolvedAt: '',
      resolvedByName: '',
      resolvedByEmail: '',
      ...fields,
    });
    const lin = linear.add({
      comments: [
        said('lc-1', '', { resolvedAt: '2026-12-01T10:00:00Z', resolvedByName: 'Kim' }),
        said('lc-2', 'lc-1', { createdAt: '2026-12-01T09:00:00Z' }),
        said('lc-3', '', { createdAt: '2026-12-01T01:00:00Z' }),
      ],
    });
    await pull(w.ctx, deps, board);
    const id = findLinear(w, lin.id);
    const thread = (n: number) => commentsOf(w.ctx, id).filter((c) => c.parent === '')[n];
    expect(thread(0)).toMatchObject({ resolved: Date.parse('2026-12-01T10:00:00Z'), resolvedBy: 'Kim' });
    expect(thread(1)).toMatchObject({ resolved: 0, resolvedBy: '' });

    const inLinear = (cid: string, fields: Partial<LinearCommentRow>) => {
      Object.assign(lin.comments.find((c) => c.id === cid) ?? {}, fields);
      changeInLinear(linear, lin.id, {});
    };
    // a reply in Linear to a thread it keeps resolved leaves it resolved here too
    lin.comments.push(said('lc-4', 'lc-1', { createdAt: '2026-12-01T12:00:00Z' }));
    changeInLinear(linear, lin.id, {});
    await pull(w.ctx, deps, board);
    expect(commentsOf(w.ctx, id)).toHaveLength(4);
    expect(thread(0)?.resolvedBy).toBe('Kim');
    inLinear('lc-1', { resolvedAt: '', resolvedByName: '' });
    inLinear('lc-3', {
      resolvedAt: '2026-12-01T11:00:00Z',
      resolvedByName: 'Sara in Linear',
      resolvedByEmail: ME.email,
    });
    await pull(w.ctx, deps, board);
    expect(thread(0)?.resolved).toBe(0);
    expect(thread(1)).toMatchObject({ resolved: Date.parse('2026-12-01T11:00:00Z'), resolvedBy: ME.name }); // her key's: her name in Linear

    await resolveThread(w.ctx, person(SARA), thread(0)?.id ?? '', true);
    changeInLinear(linear, lin.id, { title: 'Touched' });
    await pull(w.ctx, deps, board); // Linear still has it open: Docket's change waits for its push
    expect(thread(0)?.resolved).toBe(w.ctx.now());
    await push(w.ctx, deps, board, id);
    expect(linear.calls).toContain('resolveComment lc-1');
    expect(lin.comments.find((c) => c.id === 'lc-1')?.resolvedAt).not.toBe('');
  });

  test('both sides changed it: the newer change wins and the history says so', async () => {
    const { w, deps, linear, board } = await connected();
    linear.add({ title: 'Shared' });
    await pull(w.ctx, deps, board);
    const id = findLinear(w, 'lin-1');
    w.tick(60_000); // Docket's clock is a day ahead of this Linear's: its edit is the newer
    await editIssue(w.ctx, person(SARA), id, { title: 'Docket’s title' });
    changeInLinear(linear, 'lin-1', { title: 'Linear’s title' });
    await pull(w.ctx, deps, board);
    expect(w.ctx.issues.get(id).title).toBe('Docket’s title');
    expect(historyOf(w.ctx, id)[0]?.detail).toContain('Docket’s change is newer');
    await push(w.ctx, deps, board, id);
    expect(linear.issues.get('lin-1')?.title).toBe('Docket’s title');

    w.tick();
    await editIssue(w.ctx, person(SARA), id, { title: 'Docket again' });
    linear.clock = w.clock.now + 60_000; // now Linear's edit is the newer
    changeInLinear(linear, 'lin-1', { title: 'Linear wins' });
    await pull(w.ctx, deps, board);
    expect(w.ctx.issues.get(id).title).toBe('Linear wins');
    expect(historyOf(w.ctx, id).some((h) => h.detail.includes('Linear’s change is newer and was kept'))).toBe(true);

    // archived in Linear while Docket's newer edit waits for its push: the edit wins, the archive still holds
    w.tick(120_000);
    await editIssue(w.ctx, person(SARA), id, { title: 'Docket last' });
    linear.clock = w.clock.now - 30_000; // after what Docket last saw, before its edit
    changeInLinear(linear, 'lin-1', { archived: true });
    await pull(w.ctx, deps, board);
    expect(w.ctx.issues.get(id)).toMatchObject({ title: 'Docket last', archived: true });
  });

  test('a failed push marks the issue, and the job fails with Linear’s reason', async () => {
    const { w, deps, linear, board } = await connected();
    const made = await createIssue(w.ctx, person(SARA), boardOf(w, board), { title: 'Ours' });
    linear.createIssue = () =>
      Effect.fail(new LinearUnreachable({ message: 'Team archived', detail: 'Error: Team archived' }));
    await refused(push(w.ctx, deps, board, made.id), 'Team archived');
    expect(w.ctx.issues.get(made.id).linearSync).toEqual({ state: 'error', note: 'Error: Team archived' });
  });
});

describe('a review and the Linear states named as one', () => {
  const st = (id: string, name: string, position: number) => ({ id, name, type: 'started', color: '', position });
  const states = [st('p', 'In Progress', 0), st('r', 'In Review', 1), st('m', 'Ready For Merge', 2)];
  const row = (id: string, name: string, role: string | null, linear = '') =>
    ({ id, name, type: 'started', role, linear }) as StatusRow;
  const board = [row('w', 'Working', 'working'), row('v', 'Review', 'review')];
  test('In Review and Ready For Merge are pulled as the Review status, never as Working', () => {
    expect(statusFor(board, { id: 'p', name: 'In Progress', type: 'started' })).toBe('w');
    expect(statusFor(board, { id: 'r', name: 'In Review', type: 'started' })).toBe('v');
    expect(statusFor(board, { id: 'm', name: 'Ready For Merge', type: 'started' })).toBe('v');
  });
  test('a link still wins over a name', () => {
    const linked = [row('w', 'Working', 'working', 'r'), row('v', 'Review', 'review', 'p')];
    expect(statusFor(linked, { id: 'r', name: 'In Review', type: 'started' })).toBe('w');
  });
  test('Review is pushed as In Review, else as the state of a merge', () => {
    expect(linearStateOf(row('v', 'Review', 'review'), states)?.name).toBe('In Review');
    const noReview = states.filter((s) => s.id !== 'r');
    expect(linearStateOf(row('v', 'Review', 'review'), noReview)?.name).toBe('Ready For Merge');
    expect(linearStateOf(row('w', 'Working', 'working'), states)?.name).toBe('In Progress');
  });
});

describe('the Linear state a status is pushed as', () => {
  const st = (id: string, name: string, type: string, position: number) => ({ id, name, type, color: '', position });
  const states = [st('t', 'Triage', 'triage', 0), st('b', 'Backlog', 'backlog', 1), st('i', 'Ideas', 'backlog', 2)];
  const status = (name: string, linear = '') => ({ name, type: 'backlog', linear }) as StatusRow;
  test('its link, else its name, else its exact type: Backlog never lands in Triage', () => {
    expect(linearStateOf(status('Backlog'), states)?.name).toBe('Backlog');
    expect(linearStateOf(status('Later'), states)?.name).toBe('Backlog');
    expect(linearStateOf(status('Ideas'), states)?.name).toBe('Ideas');
    expect(linearStateOf(status('Backlog', 't'), states)?.name).toBe('Triage');
    expect(linearStateOf(status('Inbox'), [st('t', 'Triage', 'triage', 0)])?.name).toBe('Triage');
  });
});
