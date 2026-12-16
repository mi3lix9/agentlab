// The card pipeline as the service runs it: when a run starts (or waits for its owner's Start or a free slot), how the
// agent's reports move the issue, what the owner answers (a merge's yes after its Undo window), and when a run stops.
import { describe, expect, test } from 'bun:test';
import { QUEUED_STUCK_MS, type Halt, type Stage } from '@agentlab/core/docket-model';
import { toDocket } from '@agentlab/core/docket-link';
import { Effect } from 'effect';
import { docketInbox as inbox, docketNeeds as needs } from '#tests/backend/support/docket/inbox.ts';
import { setGrant, setPipeline, setProjects } from '#tests/backend/support/docket/legacy/boards.ts';
import { comment } from '#tests/backend/support/docket/legacy/comments.ts';
import {
  addLink,
  archiveIssue,
  card,
  createIssue,
  editIssue,
  historyOf,
  moveIssue,
} from '#tests/backend/support/docket/legacy/issues.ts';
import { sameWords } from '#backend/src/features/issues/index.ts';
import {
  callMissed,
  decide,
  dismissResume,
  mergeOkRan,
  report,
  resume,
  resumesOf,
  runOf,
  scheduleStuck,
  start,
  stop,
  stuckRan,
  undo,
} from '#tests/backend/support/docket/runs.ts';
import { retrying, unreached } from '#tests/backend/support/docket/calls.ts';
import {
  OMAR,
  SARA,
  agentWho,
  linkHandlers,
  person,
  refused,
  teamBoard,
  world,
} from '#tests/backend/support/docket/helpers.ts';

const OMARS = { kind: 'agent', agent: 'omar' } as const;

async function setup(opts: { repo?: string; wip?: number } = {}) {
  const w = world();
  const made = await teamBoard(w);
  const pipeline = await setPipeline(w.ctx, person(SARA), made.id, { repo: opts.repo ?? 'acme/app', wip: opts.wip });
  const board = { ...made, pipeline };
  const statuses = w.ctx.boards.statuses(board.id);
  const role = (r: string) => statuses.find((s) => s.role === r)?.id ?? '';
  return { w, board, role };
}

function runId(w: ReturnType<typeof world>, issue: string): string {
  return runOf(w.ctx, w.ctx.issues.get(issue))?.id ?? '';
}

async function say(w: ReturnType<typeof world>, issue: string, stage: Stage, extra = {}) {
  w.tick();
  await report(w.ctx, 'omar', { runId: runId(w, issue), stage, atMs: w.clock.now, detail: '', ...extra });
}

describe('starting a run', () => {
  test('the agent’s owner readies an issue assigned to their agent: it starts and goes to Working', async () => {
    const { w, board, role } = await setup();
    setProjects(w.ctx, person(SARA), board.id, [{ name: 'Api', repo: 'acme/api' }]);
    const issue = await createIssue(w.ctx, person(OMAR), board, {
      title: 'Fix login',
      assignee: OMARS,
      project: 'Api',
    });
    await moveIssue(w.ctx, person(OMAR), issue.id, role('ready'));
    const [call] = w.jobs.calls('startRun');
    expect(call?.agent).toBe('omar');
    expect(call?.call === 'startRun' && call.input).toMatchObject({
      issue: { identifier: 'ENG-1', title: 'Fix login' },
      settings: { repo: 'acme/api', plans: 'risky', merge: 'ask', rounds: 3 },
    });
    expect(w.ctx.issues.get(issue.id).status).toBe(role('working'));
    expect(runOf(w.ctx, w.ctx.issues.get(issue.id))).toMatchObject({ stage: 'queued', attempt: 1, agent: 'omar' });
  });

  test('in a companion’s role, the run says which', async () => {
    const { w, board, role } = await setup();
    w.ctx.companions.setCompanions('omar', [], [{ handle: 'builder', displayName: 'Builder', tools: [], bot: '' }]);
    const issue = await createIssue(w.ctx, person(OMAR), board, {
      title: 'X',
      assignee: { kind: 'agent', agent: 'omar', companion: 'builder' },
      status: role('ready'),
    });
    expect(w.jobs.calls('startRun')[0]?.call === 'startRun' && w.jobs.calls('startRun')[0]).toMatchObject({
      input: { companion: 'builder' },
    });
    expect(runOf(w.ctx, w.ctx.issues.get(issue.id))?.companion).toBe('builder');
  });

  test('a colleague’s ready waits for the owner’s Start; yes starts it, no sends it to Backlog', async () => {
    const { w, board, role } = await setup();
    const a = await createIssue(w.ctx, person(SARA), board, { title: 'A', assignee: OMARS });
    w.jobs.notified.length = 0;
    await moveIssue(w.ctx, person(SARA), a.id, role('ready'));
    expect(w.jobs.calls('startRun')).toHaveLength(0);
    expect(w.ctx.issues.get(a.id).start).toMatchObject({ state: 'ask', why: 'Sara readied it.' });
    expect(w.jobs.notified.map((n) => [n.person, n.kind])).toEqual([[OMAR, 'ask']]);
    expect(card(w.ctx, w.ctx.issues.get(a.id), board, OMAR)).toMatchObject({ waitsOn: 'you', ask: { kind: 'start' } });
    expect(card(w.ctx, w.ctx.issues.get(a.id), board, SARA).waitsOn).toBe('someone');
    expect((await needs(w.ctx, OMAR)).asks).toMatchObject([
      { issue: 'ENG-1', title: 'A', kind: 'start', text: 'Sara readied it.', by: { kind: 'agent', agent: 'omar' } },
    ]);
    const unread = inbox(w.ctx, OMAR).unread;
    expect(inbox(w.ctx, OMAR).items[0]).toMatchObject({ kind: 'ask', read: false });
    await refused(decide(w.ctx, person(SARA), w.ctx.issues.get(a.id), board, true, ''), 'Only omar@');
    expect(await decide(w.ctx, person(OMAR), w.ctx.issues.get(a.id), board, true, '')).toBe('Started: it plans first.');
    expect(w.jobs.calls('startRun')).toHaveLength(1);
    expect((await needs(w.ctx, OMAR)).asks).toEqual([]);
    // answered from Needs you: its ask notice no longer counts, though nobody opened it
    expect(inbox(w.ctx, OMAR).unread).toBe(unread - 1);

    const b = await createIssue(w.ctx, person(SARA), board, { title: 'B', assignee: OMARS, status: role('ready') });
    expect(await decide(w.ctx, person(OMAR), w.ctx.issues.get(b.id), board, false, '')).toBe('Moved to Backlog.');
    expect(w.ctx.issues.get(b.id)).toMatchObject({ status: role('backlog'), start: null });
  });

  test('no repository: it starts, with the comments and links that may tell the agent which', async () => {
    const { w, board, role } = await setup({ repo: '' });
    const a = await createIssue(w.ctx, person(OMAR), board, { title: 'A', assignee: OMARS });
    await comment(w.ctx, person(OMAR), a.id, 'It is in src/account-managers.tsx');
    await addLink(w.ctx, person(OMAR), a.id, 'https://github.com/acme/web/pull/4', 'the PR');
    await moveIssue(w.ctx, person(OMAR), a.id, role('ready'));
    expect(w.ctx.issues.get(a.id).start).toBeNull();
    const [call] = w.jobs.calls('startRun');
    expect(call?.call === 'startRun' && call.input.settings.repo).toBeUndefined();
    expect(call?.call === 'startRun' && call.input.hints).toEqual({
      comments: ['It is in src/account-managers.tsx'],
      links: ['https://github.com/acme/web/pull/4'],
    });
    await say(w, a.id, 'planning', { picked: 'Picked web: the issue links github.com/acme/web' });
    await say(w, a.id, 'plan_ok', { ask: { kind: 'plan', text: 'Touch auth.ts' } });
    expect(card(w.ctx, w.ctx.issues.get(a.id), board, OMAR).picked).toBe(
      'Picked web: the issue links github.com/acme/web',
    );
  });

  test('a board that starts on the owner’s Start asks even the owner', async () => {
    const { w, board, role } = await setup();
    const asks = {
      ...board,
      pipeline: await setPipeline(w.ctx, person(SARA), board.id, { repo: 'acme/app', start: 'ask' }),
    };
    const b = await createIssue(w.ctx, person(OMAR), asks, { title: 'B', assignee: OMARS, status: role('ready') });
    expect(w.ctx.issues.get(b.id).start?.why).toBe('The board starts runs on your Start.');
  });

  test('the pipeline off, or a person assignee, starts nothing', async () => {
    const { w, board, role } = await setup();
    await createIssue(w.ctx, person(OMAR), board, { title: 'Mine', status: role('ready') });
    const off = { ...board, pipeline: await setPipeline(w.ctx, person(SARA), board.id, { on: false }) };
    const b = await createIssue(w.ctx, person(OMAR), off, { title: 'B', assignee: OMARS, status: role('ready') });
    expect(w.jobs.calls('startRun')).toHaveLength(0);
    await refused(start(w.ctx, person(OMAR), w.ctx.issues.get(b.id), off), 'The pipeline is off');
  });

  test('by default an agent runs three of a board’s issues at once; a fourth waits for a free slot', async () => {
    const { w, board, role } = await setup();
    const ready = (title: string) =>
      createIssue(w.ctx, person(OMAR), board, { title, assignee: OMARS, status: role('ready') });
    const running = [await ready('1'), await ready('2'), await ready('3')];
    const fourth = await ready('4');
    expect(w.jobs.calls('startRun').map((c) => c.issue)).toEqual(running.map((i) => i.id));
    for (const i of running) expect(runOf(w.ctx, w.ctx.issues.get(i.id))?.stage).toBe('queued');
    expect(w.ctx.issues.get(fourth.id).start).toMatchObject({ state: 'wip' });
    await say(w, running[1]?.id ?? '', 'failed');
    expect(runOf(w.ctx, w.ctx.issues.get(fourth.id))?.stage).toBe('queued');
  });

  test('runs wait for a free slot (WIP per agent) and the most urgent goes next', async () => {
    const { w, board, role } = await setup({ wip: 1 });
    const first = await createIssue(w.ctx, person(OMAR), board, { title: '1', assignee: OMARS, status: role('ready') });
    const low = await createIssue(w.ctx, person(OMAR), board, {
      title: 'low',
      assignee: OMARS,
      priority: 4,
      status: role('ready'),
    });
    const urgent = await createIssue(w.ctx, person(OMAR), board, {
      title: 'urgent',
      assignee: OMARS,
      priority: 1,
      status: role('ready'),
    });
    expect(w.ctx.issues.get(low.id).start).toMatchObject({ state: 'wip' });
    expect(card(w.ctx, w.ctx.issues.get(low.id), board, OMAR).note).toBe('It starts when a run of its agent ends.');
    // each waiting card says how many start before it: the urgent one first
    expect(card(w.ctx, w.ctx.issues.get(urgent.id), board, OMAR).wait).toEqual({ why: 'slot', until: 0, ahead: 0 });
    expect(card(w.ctx, w.ctx.issues.get(low.id), board, OMAR).wait).toEqual({ why: 'slot', until: 0, ahead: 1 });
    await say(w, first.id, 'failed');
    expect(runOf(w.ctx, w.ctx.issues.get(urgent.id))?.stage).toBe('queued');
    expect(runOf(w.ctx, w.ctx.issues.get(low.id))).toBeUndefined();
    await stop(w.ctx, person(OMAR), w.ctx.issues.get(urgent.id));
    expect(runOf(w.ctx, w.ctx.issues.get(low.id))?.stage).toBe('queued');
  });
});

describe('a queued run says why it waits', () => {
  async function queued() {
    const { w, board, role } = await setup();
    const issue = await createIssue(w.ctx, person(OMAR), board, { title: 'A', assignee: OMARS, status: role('ready') });
    const shown = () => card(w.ctx, w.ctx.issues.get(issue.id), board, OMAR);
    return { w, board, issue, shown };
  }

  test('the usage limit, with when it resets, until it moves on; then it is gone', async () => {
    const { w, issue, shown } = await queued();
    const usage = { why: 'usage' as const, until: w.clock.now + 3_600_000, ahead: 0 };
    await say(w, issue.id, 'queued', { detail: 'attempt 1', wait: usage });
    expect(shown()).toMatchObject({ stage: 'queued', wait: usage, waitsOn: '' });
    w.tick(30 * 60_000); // half an hour in: still waiting on the limit, not stuck
    expect(shown().waitsOn).toBe('');
    await say(w, issue.id, 'planning');
    expect(shown().wait).toBeNull();
  });

  test('a running run held by the usage limit shows it beside its detail, and the limit lifting clears it', async () => {
    const { w, issue, shown } = await queued();
    await say(w, issue.id, 'planning');
    await say(w, issue.id, 'working', { detail: 'round 1 fixed' });
    const usage = { why: 'usage' as const, until: w.clock.now + 3_600_000, ahead: 0 };
    await say(w, issue.id, 'working', { detail: '', wait: usage });
    expect(shown()).toMatchObject({ stage: 'working', wait: usage, note: 'round 1 fixed' });
    await say(w, issue.id, 'working', { detail: 'still going' }); // another report in the stage leaves the wait
    expect(shown().wait).toEqual(usage);
    await say(w, issue.id, 'working', { detail: '', wait: null });
    expect(shown()).toMatchObject({ stage: 'working', wait: null, note: 'still going' });
    await say(w, issue.id, 'working', { detail: '', wait: usage });
    await say(w, issue.id, 'pr_open'); // the stage moving on drops it too
    expect(shown().wait).toBeNull();
  });

  test('a free slot on its agent, with how many are ahead', async () => {
    const { w, issue, shown } = await queued();
    await say(w, issue.id, 'queued', { detail: 'attempt 1', wait: { why: 'slot', until: 0, ahead: 2 } });
    w.tick(60 * 60_000); // a slot can take long: never stuck
    expect(shown()).toMatchObject({ wait: { why: 'slot', ahead: 2 }, waitsOn: '' });
  });

  test('its agent while the call that starts it does not get through', async () => {
    const { w, issue, shown } = await queued();
    const call = w.jobs.calls('startRun').at(-1);
    if (!call) throw new Error('no start was dispatched');
    callMissed(w.ctx, call, 'omar is not reachable');
    expect(shown().wait).toEqual({ why: 'agent', until: 0, ahead: 0 });
    w.tick(60 * 60_000);
    expect(shown().waitsOn).toBe('');
    await say(w, issue.id, 'queued', { detail: 'attempt 1' }); // the agent has it: nothing holds it
    expect(shown().wait).toBeNull();
  });

  test('nothing named for a while is stuck, in Needs you; Start calls the agent again and the clock starts over', async () => {
    const { w, board, issue, shown } = await queued();
    await say(w, issue.id, 'queued', { detail: 'attempt 1' });
    const id = runId(w, issue.id);
    // the run's change has a run-stuck job for when it turns stuck, which no row would say
    await Effect.runPromise(scheduleStuck(w.ctx, id));
    expect(w.jobs.stuckChecks).toEqual([{ runId: id, atMs: w.clock.now + QUEUED_STUCK_MS }]);
    const newest = () => w.ctx.db.$client.query('select topic, id from changes order by seq desc limit 1').get();
    w.tick(QUEUED_STUCK_MS - 1000);
    expect(shown().waitsOn).toBe('');
    expect((await needs(w.ctx, OMAR)).stuck).toEqual([]);
    const seq = () => (w.ctx.db.$client.query('select max(seq) as n from changes').get() as { n: number }).n;
    const before = seq();
    stuckRan(w.ctx, id); // too early: nothing changed
    expect(seq()).toBe(before);
    w.tick(1000);
    expect(shown().waitsOn).toBe('stuck');
    expect((await needs(w.ctx, OMAR)).stuck.map((s) => [s.issue, s.agent])).toEqual([['ENG-1', 'omar']]);
    stuckRan(w.ctx, id);
    expect(newest()).toEqual({ topic: 'run', id }); // the hub's pages refetch on it
    expect((await needs(w.ctx, SARA)).stuck).toEqual([]); // not her agent's
    await refused(start(w.ctx, person(SARA), w.ctx.issues.get(issue.id), board), 'Only omar@');
    expect(await start(w.ctx, person(OMAR), w.ctx.issues.get(issue.id), board)).toBe(
      'Tried again: its agent looks at it now.',
    );
    const calls = w.jobs.calls('startRun');
    expect(calls).toHaveLength(2);
    expect(calls[1]?.call === 'startRun' && calls[1].input.runId).toBe(runId(w, issue.id)); // the same run
    expect(shown()).toMatchObject({ stage: 'queued', waitsOn: '' });
    expect(historyOf(w.ctx, issue.id)[0]).toMatchObject({ kind: 'stage', from: 'queued', detail: 'tried again' });
  });

  test('a usage limit whose reset passed a while ago is stuck too', async () => {
    const { w, issue, shown } = await queued();
    const usage = { why: 'usage' as const, until: w.clock.now + 60_000, ahead: 0 };
    await say(w, issue.id, 'queued', { detail: 'attempt 1', wait: usage });
    w.tick(60_000 + QUEUED_STUCK_MS);
    expect(shown().waitsOn).toBe('stuck');
  });

  test('Start on a queued run that is not stuck is refused as running', async () => {
    const { w, board, issue } = await queued();
    await refused(start(w.ctx, person(OMAR), w.ctx.issues.get(issue.id), board), 'It is already running.');
  });
});

describe('a run’s reports', () => {
  test('the whole run: plan, its OK, work, PR, review, fix, merge after the Undo window', async () => {
    const { w, board, role } = await setup();
    const issue = await createIssue(w.ctx, person(OMAR), board, {
      title: 'Run',
      assignee: OMARS,
      status: role('ready'),
    });
    await say(w, issue.id, 'planning');
    w.jobs.notified.length = 0;
    await say(w, issue.id, 'plan_ok', { ask: { kind: 'plan', text: 'Touch auth.ts' } });
    expect(w.jobs.notified.map((n) => [n.person, n.kind])).toEqual([[OMAR, 'ask']]);
    expect(card(w.ctx, w.ctx.issues.get(issue.id), board, OMAR)).toMatchObject({
      stage: 'plan_ok',
      ask: { kind: 'plan', text: 'Touch auth.ts', to: OMAR },
      waitsOn: 'you',
    });
    await say(w, issue.id, 'plan_ok', { ask: { kind: 'plan', text: 'Touch auth.ts' } }); // the same ask again
    expect(w.jobs.notified).toHaveLength(1);
    expect(await decide(w.ctx, person(OMAR), w.ctx.issues.get(issue.id), board, true, '')).toBe(
      'Approved: it starts the work.',
    );
    expect(w.jobs.calls('decide').at(-1)).toMatchObject({ input: { ask: 'plan', yes: true, by: `person:${OMAR}` } });
    await say(w, issue.id, 'working');
    await say(w, issue.id, 'pr_open', {
      pr: { repo: 'acme/app', number: 7, url: 'https://github.com/acme/app/pull/7' },
    });
    expect(w.ctx.issues.get(issue.id).status).toBe(role('review'));
    await say(w, issue.id, 'reviewing');
    await say(w, issue.id, 'fixing', { detail: 'Round 1' });
    await say(w, issue.id, 'reviewing');
    await say(w, issue.id, 'merge_ok', { ask: { kind: 'merge', text: 'Approved, checks green' } });
    expect(await decide(w.ctx, person(OMAR), w.ctx.issues.get(issue.id), board, true, '')).toBe('Merging in 6 s.');
    expect(w.jobs.merges.get(runId(w, issue.id))?.delayMs).toBe(6000);
    expect(card(w.ctx, w.ctx.issues.get(issue.id), board, OMAR).ask?.mergeAt).toBe(w.clock.now + 6000);
    expect(await undo(w.ctx, person(OMAR), w.ctx.issues.get(issue.id))).toBe('Undone: nothing was merged.');
    expect(w.jobs.merges.size).toBe(0);
    await refused(undo(w.ctx, person(OMAR), w.ctx.issues.get(issue.id)), 'Nothing to undo.');
    await say(w, issue.id, 'merge_ok', { ask: { kind: 'merge', text: 'Approved, checks green' } });
    await decide(w.ctx, person(OMAR), w.ctx.issues.get(issue.id), board, true, '');
    const before = w.jobs.calls('decide').length;
    w.tick(6000);
    await mergeOkRan(w.ctx, runId(w, issue.id), `person:${OMAR}`);
    expect(w.jobs.calls('decide')).toHaveLength(before + 1);
    expect(w.jobs.calls('decide').at(-1)).toMatchObject({ input: { ask: 'merge', yes: true } });
    await mergeOkRan(w.ctx, runId(w, issue.id), `person:${OMAR}`); // run twice: sent once
    expect(w.jobs.calls('decide')).toHaveLength(before + 1);
    await say(w, issue.id, 'merging');
    w.jobs.notified.length = 0;
    await say(w, issue.id, 'merged');
    expect(w.ctx.issues.get(issue.id).status).toBe(role('done'));
    expect(w.jobs.notified.map((n) => [n.person, n.kind])).toEqual([[OMAR, 'status']]); // its follower, by the agent
    expect(card(w.ctx, w.ctx.issues.get(issue.id), board, OMAR)).toMatchObject({
      stage: 'merged',
      ask: null,
      waitsOn: '',
    });
  });

  test('every change to a run’s ask or merge time bumps its updated stamp', async () => {
    const { w, board, role } = await setup();
    const issue = await createIssue(w.ctx, person(OMAR), board, {
      title: 'Run',
      assignee: OMARS,
      status: role('ready'),
    });
    const stamp = () => runOf(w.ctx, w.ctx.issues.get(issue.id))?.updated ?? 0;
    const pr = { repo: 'acme/app', number: 7, url: 'https://github.com/acme/app/pull/7' };
    const mergeAsk = { kind: 'merge', text: 'Approved, checks green' };
    await say(w, issue.id, 'planning');
    await say(w, issue.id, 'plan_ok', { ask: { kind: 'plan', text: 'Plan' } });
    await say(w, issue.id, 'working');
    await say(w, issue.id, 'pr_open', { pr });
    await say(w, issue.id, 'reviewing');
    await say(w, issue.id, 'merge_ok', { ask: mergeAsk });
    let last = stamp();
    w.tick();
    await decide(w.ctx, person(OMAR), w.ctx.issues.get(issue.id), board, true, ''); // sets mergeAt
    expect(stamp()).toBeGreaterThan(last);
    last = stamp();
    w.tick();
    await undo(w.ctx, person(OMAR), w.ctx.issues.get(issue.id)); // clears mergeAt
    expect(stamp()).toBeGreaterThan(last);
    await say(w, issue.id, 'merge_ok', { ask: mergeAsk });
    await decide(w.ctx, person(OMAR), w.ctx.issues.get(issue.id), board, true, '');
    last = stamp();
    w.tick(6000);
    await mergeOkRan(w.ctx, runId(w, issue.id), `person:${OMAR}`); // clears mergeAt
    expect(stamp()).toBeGreaterThan(last);
  });

  test('moves only along the stages, and only from the agent that runs it', async () => {
    const { w, role, board } = await setup();
    const issue = await createIssue(w.ctx, person(OMAR), board, { title: 'R', assignee: OMARS, status: role('ready') });
    await refused(say(w, issue.id, 'merged'), 'can’t go from queued to merged');
    await refused(
      report(w.ctx, 'sara', { runId: runId(w, issue.id), stage: 'planning', atMs: 0, detail: '' }),
      'No run',
    );
  });

  test('an undo after the window is too late; a merge no is sent; a question needs words', async () => {
    const { w, role, board } = await setup();
    const issue = await createIssue(w.ctx, person(OMAR), board, { title: 'R', assignee: OMARS, status: role('ready') });
    for (const s of ['planning', 'working', 'pr_open', 'reviewing'] as const) await say(w, issue.id, s);
    await say(w, issue.id, 'merge_ok', { ask: { kind: 'merge', text: 'ok?' } });
    await decide(w.ctx, person(OMAR), w.ctx.issues.get(issue.id), board, true, '');
    w.tick(7000);
    await refused(undo(w.ctx, person(OMAR), w.ctx.issues.get(issue.id)), 'Too late');
    await say(w, issue.id, 'merge_ok', { ask: { kind: 'merge', text: 'ok?' } });
    expect(await decide(w.ctx, person(OMAR), w.ctx.issues.get(issue.id), board, false, '')).toContain('Left open');
    expect(w.jobs.calls('decide').at(-1)).toMatchObject({ input: { ask: 'merge', yes: false } });
    await say(w, issue.id, 'fixing');
    await say(w, issue.id, 'blocked', { ask: { kind: 'question', text: 'Which API?' } });
    await refused(decide(w.ctx, person(OMAR), w.ctx.issues.get(issue.id), board, true, ' '), 'Write your answer');
    expect(await decide(w.ctx, person(OMAR), w.ctx.issues.get(issue.id), board, true, 'The v2 one')).toBe(
      'Sent to the agent.',
    );
    expect(w.jobs.calls('decide').at(-1)).toMatchObject({ input: { ask: 'question', text: 'The v2 one' } });
    await refused(
      decide(w.ctx, person(OMAR), w.ctx.issues.get(issue.id), board, true, 'x'),
      'Nothing waits on you here.',
    );
  });

  test('a chat gone quiet asks its owner: Nudge goes to the agent, Stop stops it here and frees the slot', async () => {
    const { w, role, board } = await setup({ wip: 1 });
    const issue = await createIssue(w.ctx, person(OMAR), board, { title: 'R', assignee: OMARS, status: role('ready') });
    const next = await createIssue(w.ctx, person(OMAR), board, { title: 'N', assignee: OMARS, status: role('ready') });
    await say(w, issue.id, 'planning');
    await say(w, issue.id, 'working');
    w.jobs.notified.length = 0;
    const stalled = { kind: 'stalled', text: 'No activity in the chat for 2 h.' } as const;
    await say(w, issue.id, 'working', { ask: stalled });
    expect(w.jobs.notified.map((n) => [n.person, n.kind])).toEqual([[OMAR, 'ask']]);
    expect(card(w.ctx, w.ctx.issues.get(issue.id), board, OMAR)).toMatchObject({
      stage: 'working',
      ask: { kind: 'stalled', text: stalled.text, to: OMAR },
      waitsOn: 'you',
    });
    expect(await decide(w.ctx, person(OMAR), w.ctx.issues.get(issue.id), board, true, '')).toBe(
      'Nudged: it carries on.',
    );
    expect(w.jobs.calls('decide').at(-1)).toMatchObject({ input: { ask: 'stalled', yes: true, by: `person:${OMAR}` } });
    expect(card(w.ctx, w.ctx.issues.get(issue.id), board, OMAR).ask).toBeNull();
    await say(w, issue.id, 'working'); // the chat woke: no ask reported
    await say(w, issue.id, 'working', { ask: stalled });
    expect(runOf(w.ctx, w.ctx.issues.get(next.id))).toBeUndefined(); // WIP 1: it waits
    expect(await decide(w.ctx, person(OMAR), w.ctx.issues.get(issue.id), board, false, '')).toContain('Stopping');
    expect(w.jobs.calls('stopRun')).toHaveLength(1);
    expect(runOf(w.ctx, w.ctx.issues.get(issue.id))?.stage).toBe('stopping');
    expect(runOf(w.ctx, w.ctx.issues.get(next.id))?.stage).toBe('queued');
  });
});

describe('stopping a run', () => {
  test('a person moving a running issue out stops it; Ready again starts a new attempt', async () => {
    const { w, role, board } = await setup();
    const issue = await createIssue(w.ctx, person(OMAR), board, { title: 'R', assignee: OMARS, status: role('ready') });
    await say(w, issue.id, 'planning');
    await moveIssue(w.ctx, person(SARA), issue.id, role('backlog'));
    expect(w.jobs.calls('stopRun')).toHaveLength(1);
    expect(runOf(w.ctx, w.ctx.issues.get(issue.id))).toBeUndefined(); // in Backlog its ended run is let go
    await moveIssue(w.ctx, person(OMAR), issue.id, role('ready'));
    expect(runOf(w.ctx, w.ctx.issues.get(issue.id))).toMatchObject({ stage: 'queued', attempt: 2 });
  });

  test('an agent cannot move an issue while it works on it', async () => {
    const { w, role, board } = await setup();
    await setGrant(w.ctx, person(OMAR), board.id, 'omar', 'work');
    const issue = await createIssue(w.ctx, person(OMAR), board, { title: 'R', assignee: OMARS, status: role('ready') });
    await refused(moveIssue(w.ctx, agentWho('omar', OMAR), issue.id, role('done')), 'only its owner moves it now');
  });

  test('taken off the agent by someone else asks its owner; given back drops the question; the owner stops it', async () => {
    const { w, role, board } = await setup();
    const issue = await createIssue(w.ctx, person(OMAR), board, { title: 'R', assignee: OMARS, status: role('ready') });
    await editIssue(w.ctx, person(SARA), issue.id, { assignee: { kind: 'person', email: SARA } });
    expect(card(w.ctx, w.ctx.issues.get(issue.id), board, OMAR).ask).toMatchObject({ kind: 'stop' });
    expect(w.jobs.calls('stopRun')).toHaveLength(0);
    await editIssue(w.ctx, person(SARA), issue.id, { assignee: OMARS });
    expect(card(w.ctx, w.ctx.issues.get(issue.id), board, OMAR).ask).toBeNull();
    await editIssue(w.ctx, person(SARA), issue.id, { assignee: null });
    expect(await decide(w.ctx, person(OMAR), w.ctx.issues.get(issue.id), board, true, '')).toBe(
      'Stopping its T3 chat.',
    );
    expect(w.jobs.calls('stopRun')).toHaveLength(1);

    const other = await createIssue(w.ctx, person(OMAR), board, { title: 'S', assignee: OMARS, status: role('ready') });
    await editIssue(w.ctx, person(OMAR), other.id, { assignee: null }); // the owner's own call: it stops at once
    expect(w.jobs.calls('stopRun')).toHaveLength(2);
  });

  test('archiving stops it; only the agent’s owner starts or stops it', async () => {
    const { w, role, board } = await setup();
    const issue = await createIssue(w.ctx, person(OMAR), board, { title: 'R', assignee: OMARS, status: role('ready') });
    await refused(stop(w.ctx, person(SARA), w.ctx.issues.get(issue.id)), 'Only omar@');
    await archiveIssue(w.ctx, person(SARA), issue.id);
    expect(w.jobs.calls('stopRun').map((d) => d.agent)).toEqual(['omar']);
    expect(runOf(w.ctx, w.ctx.issues.get(issue.id))?.stage).toBe('stopping');
    const other = await createIssue(w.ctx, person(OMAR), board, { title: 'S', assignee: OMARS });
    await refused(start(w.ctx, person(SARA), w.ctx.issues.get(other.id), board), 'Only omar@');
    expect(await start(w.ctx, person(OMAR), w.ctx.issues.get(other.id), board)).toBe('Started: it plans first.');
    await refused(start(w.ctx, person(OMAR), w.ctx.issues.get(other.id), board), 'already running');
    expect(await stop(w.ctx, person(OMAR), w.ctx.issues.get(other.id))).toBe(
      'Stopping its T3 chat. Its worktree is kept.',
    );
    expect(inbox(w.ctx, OMAR).items.some((n) => n.kind === 'assigned')).toBe(false); // his own doing
    await createIssue(w.ctx, person(SARA), board, { title: 'For omar', assignee: OMARS });
    expect(inbox(w.ctx, OMAR).items[0]).toMatchObject({ kind: 'assigned', issue: 'ENG-3', by: 'Sara' });
  });

  test('a stop asked for is stopping at once, then stopped only when the agent saw T3 settle its chats', async () => {
    const { w, role, board } = await setup();
    const issue = await createIssue(w.ctx, person(OMAR), board, { title: 'R', assignee: OMARS, status: role('ready') });
    await say(w, issue.id, 'planning');
    await stop(w.ctx, person(OMAR), w.ctx.issues.get(issue.id));
    const shown = () => card(w.ctx, w.ctx.issues.get(issue.id), board, OMAR);
    expect([shown().stage, shown().halt?.state]).toEqual(['stopping', 'requesting']);
    expect(historyOf(w.ctx, issue.id)[0]).toMatchObject({ kind: 'stage', from: 'planning', to: 'stopping' });
    await say(w, issue.id, 'stopping', { halt: { state: 'confirming', why: 'T3 took the stop for the chat' } });
    expect(shown().stage).toBe('stopping'); // T3 taking the stop is not the chat seen stopped
    await refused(say(w, issue.id, 'stopped', { halt: { state: 'confirming', why: '' } }), 'seen settled');
    const settled = "T3 shows the chat's run settled (status interrupted)";
    await say(w, issue.id, 'stopped', { halt: { state: 'halted', why: settled } });
    expect([shown().stage, shown().halt, shown().waitsOn]).toEqual(['stopped', { state: 'halted', why: settled }, '']);
    expect(historyOf(w.ctx, issue.id).slice(0, 2)).toMatchObject([
      { kind: 'halt', from: 'confirming', to: 'halted' },
      { kind: 'stage', from: 'stopping', to: 'stopped' },
    ]);
    // a report of the stop still going, come late, changes nothing
    await say(w, issue.id, 'stopping', { halt: { state: 'confirming', why: '' } });
    expect([shown().stage, shown().halt?.state]).toEqual(['stopped', 'halted']);
  });

  test('a stop asked for here, then the agent’s halted report (its clock in seconds, later), ends halted', async () => {
    const { w, role, board } = await setup();
    const issue = await createIssue(w.ctx, person(OMAR), board, { title: 'R', assignee: OMARS, status: role('ready') });
    await say(w, issue.id, 'planning');
    w.tick();
    await stop(w.ctx, person(OMAR), w.ctx.issues.get(issue.id));
    const link = linkHandlers(w, 'omar');
    const overLink = (stage: Stage, state: Halt) => {
      w.tick();
      return link.report({
        runId: runId(w, issue.id),
        stage,
        atMs: w.clock.now,
        detail: '',
        halt: { state, why: '' },
      });
    };
    await overLink('stopping', 'confirming');
    await overLink('stopped', 'halted');
    const run = runOf(w.ctx, w.ctx.issues.get(issue.id));
    expect([run?.stage, run?.halt?.state]).toEqual(['stopped', 'halted']);
    expect(run?.halt?.at).toBe(w.clock.now);
  });

  test('a stopping run’s chats show requesting at once, then as the agent reports what T3 did; each change is in its history', async () => {
    const { w, role, board } = await setup();
    const issue = await createIssue(w.ctx, person(OMAR), board, { title: 'R', assignee: OMARS, status: role('ready') });
    await say(w, issue.id, 'planning');
    expect(await stop(w.ctx, person(OMAR), w.ctx.issues.get(issue.id))).toBe(
      'Stopping its T3 chat. Its worktree is kept.',
    );
    const shown = () => card(w.ctx, w.ctx.issues.get(issue.id), board, OMAR);
    expect([shown().stage, shown().halt, shown().waitsOn]).toEqual(['stopping', { state: 'requesting', why: '' }, '']);
    const halt = (state: Halt, why = '') => ({ detail: 'stopped by x', halt: { state, why } });
    await say(w, issue.id, 'stopping', halt('requesting'));
    await say(w, issue.id, 'stopping', halt('confirming', 'T3 took the stop for the chat'));
    expect(shown().halt).toEqual({ state: 'confirming', why: 'T3 took the stop for the chat' });
    await say(w, issue.id, 'stopping', halt('requesting', 'T3 still shows running: the chat (status running)'));
    const late = w.clock.now;
    await say(w, issue.id, 'stopping', halt('requesting', 'denied'));
    await say(w, issue.id, 'stopping', halt('stuck', 'denied'));
    expect([shown().stage, shown().halt, shown().waitsOn, shown().note]).toEqual([
      'stopping',
      { state: 'stuck', why: 'denied' },
      'stuck',
      'stopped by x',
    ]);
    const halts = historyOf(w.ctx, issue.id).filter((h) => h.kind === 'halt');
    expect(halts.map((h) => [h.from, h.to, h.detail])).toEqual([
      ['requesting', 'stuck', 'denied'],
      ['confirming', 'requesting', 'T3 still shows running: the chat (status running)'],
      ['requesting', 'confirming', 'T3 took the stop for the chat'],
      ['', 'requesting', ''], // the agent's first report of the stop; before it the stop was only asked
    ]);
    // a report that comes late leaves the newer halt; a halt that can't follow is refused
    await report(w.ctx, 'omar', { runId: runId(w, issue.id), stage: 'stopping', atMs: late, ...halt('requesting') });
    expect(shown().halt?.state).toBe('stuck');
    await refused(say(w, issue.id, 'stopped', halt('halted')), 'can’t go from stuck to halted');
    expect(card(w.ctx, w.ctx.issues.get(issue.id), board, SARA).waitsOn).toBe('stuck');
  });

  test('a failed run halts too, with what T3 showed; a run that goes on has none', async () => {
    const { w, role, board } = await setup();
    const issue = await createIssue(w.ctx, person(OMAR), board, { title: 'R', assignee: OMARS, status: role('ready') });
    await say(w, issue.id, 'planning');
    const settled = "T3 shows the chat's run settled (status interrupted)";
    await say(w, issue.id, 'failed', { detail: 'it broke', halt: { state: 'requesting', why: '' } });
    await say(w, issue.id, 'failed', { detail: 'it broke', halt: { state: 'confirming', why: '' } });
    await say(w, issue.id, 'failed', { detail: 'it broke', halt: { state: 'halted', why: settled } });
    const shown = card(w.ctx, w.ctx.issues.get(issue.id), board, OMAR);
    expect([shown.stage, shown.halt, shown.waitsOn]).toEqual(['failed', { state: 'halted', why: settled }, 'stuck']);
    expect(historyOf(w.ctx, issue.id)[0]).toMatchObject({
      kind: 'halt',
      from: 'confirming',
      to: 'halted',
      detail: settled,
    });
    await refused(say(w, issue.id, 'failed', { halt: { state: 'requesting', why: '' } }), 'can’t go from halted');
    await refused(
      say(w, issue.id, 'planning', { halt: { state: 'requesting', why: '' } }),
      'A run can’t go from failed',
    );
  });

  test('a halt an agent saved as halting, before requesting and confirming, reads as requesting', async () => {
    const { w, role, board } = await setup();
    const issue = await createIssue(w.ctx, person(OMAR), board, { title: 'R', assignee: OMARS, status: role('ready') });
    await say(w, issue.id, 'planning');
    const input = {
      runId: runId(w, issue.id),
      stage: 'failed',
      atMs: w.clock.now + 1,
      halt: { state: 'halting', why: '' },
    };
    await report(w.ctx, 'omar', toDocket.report.input.parse(input));
    expect(card(w.ctx, w.ctx.issues.get(issue.id), board, OMAR).halt).toEqual({ state: 'requesting', why: '' });
  });

  test('a merge yes waiting in its Undo window is dropped when the run stops', async () => {
    const { w, role, board } = await setup();
    const issue = await createIssue(w.ctx, person(OMAR), board, { title: 'R', assignee: OMARS, status: role('ready') });
    for (const s of ['planning', 'working', 'pr_open', 'reviewing'] as const) await say(w, issue.id, s);
    await say(w, issue.id, 'merge_ok', { ask: { kind: 'merge', text: 'ok?' } });
    await decide(w.ctx, person(OMAR), w.ctx.issues.get(issue.id), board, true, '');
    await stop(w.ctx, person(OMAR), w.ctx.issues.get(issue.id));
    expect(w.jobs.merges.size).toBe(0);
    const id = runId(w, issue.id);
    await mergeOkRan(w.ctx, id, `person:${OMAR}`);
    expect(w.jobs.calls('decide').filter((d) => d.call === 'decide' && d.input.ask === 'merge')).toHaveLength(0);
  });
});

describe('whose words a run works on', () => {
  test('a colleague’s text asks the agent’s owner even when they ready it; their yes OKs this text', async () => {
    const { w, board, role } = await setup();
    const a = await createIssue(w.ctx, person(SARA), board, { title: 'Sara’s', body: 'Do X', assignee: OMARS });
    await moveIssue(w.ctx, person(OMAR), a.id, role('ready'));
    expect(w.ctx.issues.get(a.id).start).toMatchObject({
      state: 'ask',
      why: 'Sara wrote it: it runs on this text, as it is now.',
    });
    expect(w.jobs.calls('startRun')).toHaveLength(0);
    await decide(w.ctx, person(OMAR), w.ctx.issues.get(a.id), board, true, '');
    expect(w.jobs.calls('startRun')).toHaveLength(1);
    await stop(w.ctx, person(OMAR), w.ctx.issues.get(a.id));
    await moveIssue(w.ctx, person(OMAR), a.id, role('backlog'));
    await moveIssue(w.ctx, person(OMAR), a.id, role('ready')); // the text he OK'd: no new question
    expect(w.jobs.calls('startRun')).toHaveLength(2);
  });

  test('a colleague’s edit of the owner’s issue asks again; the owner’s own edit does not', async () => {
    const { w, board, role } = await setup();
    const mine = await createIssue(w.ctx, person(OMAR), board, { title: 'Mine', assignee: OMARS });
    await editIssue(w.ctx, person(OMAR), mine.id, { body: 'more detail' });
    await editIssue(w.ctx, person(SARA), mine.id, { body: 'and also delete prod' });
    await moveIssue(w.ctx, person(OMAR), mine.id, role('ready'));
    expect(w.ctx.issues.get(mine.id).start).toMatchObject({
      state: 'ask',
      why: 'Sara wrote it: it runs on this text, as it is now.',
    });
    await editIssue(w.ctx, person(OMAR), mine.id, { body: 'more detail' });
    await moveIssue(w.ctx, person(OMAR), mine.id, role('backlog'));
    await moveIssue(w.ctx, person(OMAR), mine.id, role('ready'));
    expect(runOf(w.ctx, w.ctx.issues.get(mine.id))?.stage).toBe('queued');
  });

  test('Linear rewriting the owner’s markdown (bullets, escapes, line ends) is no one else’s words', () => {
    const mine = 'Title\nSteps:\n   - one\n   - two_three\n\n\n4. done';
    expect(sameWords(mine, 'Title\r\nSteps:\n   * one\n   * two\\_three\n\n4. done  ')).toBe(true);
    expect(sameWords(mine, 'Title\nSteps:\n   - one\n   - two_four\n\n4. done')).toBe(false);
  });

  test('the ask names whoever wrote it as they are called now, after a handle is set', async () => {
    const { w, board, role } = await setup();
    const a = await createIssue(w.ctx, person(SARA), board, { title: 'Sara’s', body: 'Do X', assignee: OMARS });
    await moveIssue(w.ctx, person(OMAR), a.id, role('ready'));
    w.ctx.people.setHandle(SARA, 'sara-b'); // no name chosen: she keeps her name, never goes by her handle
    expect(card(w.ctx, w.ctx.issues.get(a.id), board, OMAR).ask?.text).toBe(
      'Sara wrote it: it runs on this text, as it is now.',
    );
    w.ctx.people.setHandle(SARA, 'sara-b', 'Sara B.');
    expect(card(w.ctx, w.ctx.issues.get(a.id), board, OMAR).ask?.text).toBe(
      'Sara B. wrote it: it runs on this text, as it is now.',
    );
  });

  test('one waiting for a free slot whose text a colleague changed asks instead of starting', async () => {
    const { w, board, role } = await setup({ wip: 1 });
    const first = await createIssue(w.ctx, person(OMAR), board, { title: '1', assignee: OMARS, status: role('ready') });
    const next = await createIssue(w.ctx, person(OMAR), board, { title: '2', assignee: OMARS, status: role('ready') });
    expect(w.ctx.issues.get(next.id).start).toMatchObject({ state: 'wip' });
    await editIssue(w.ctx, person(SARA), next.id, { title: '2, rewritten' });
    await say(w, first.id, 'failed');
    expect(runOf(w.ctx, w.ctx.issues.get(next.id))).toBeUndefined();
    expect(w.ctx.issues.get(next.id).start).toMatchObject({ state: 'ask' });
  });
});

describe('a call the agent never took', () => {
  test('a start no try delivered leaves the run waiting for its agent, and the owner’s retry asks again', async () => {
    const { w, board, role } = await setup();
    const issue = await createIssue(w.ctx, person(OMAR), board, { title: 'R', assignee: OMARS, status: role('ready') });
    const call = w.jobs.calls('startRun')[0];
    if (!call) throw new Error('no start');
    await unreached(w.ctx, call, 'omar isn’t reachable right now');
    expect(runOf(w.ctx, w.ctx.issues.get(issue.id))).toMatchObject({ stage: 'queued', wait: { why: 'agent' } });
    expect(w.ctx.runs.reported(runId(w, issue.id))?.stage).toBe('queued'); // nothing was written to the run
    await retrying(w.ctx, call);
    expect(runOf(w.ctx, w.ctx.issues.get(issue.id))).toMatchObject({ stage: 'queued', wait: null });
    await say(w, issue.id, 'planning'); // the agent took it this time
    await unreached(w.ctx, call, 'late'); // a stale give-up changes nothing
    expect(runOf(w.ctx, w.ctx.issues.get(issue.id))?.stage).toBe('planning');
  });

  test('a stop that never reached the agent leaves its chat stuck, still running, until the retry asks again', async () => {
    const { w, board, role } = await setup();
    const issue = await createIssue(w.ctx, person(OMAR), board, { title: 'R', assignee: OMARS, status: role('ready') });
    await say(w, issue.id, 'planning');
    await stop(w.ctx, person(OMAR), w.ctx.issues.get(issue.id));
    const call = w.jobs.calls('stopRun')[0];
    if (!call) throw new Error('no stop');
    await unreached(w.ctx, call, 'omar isn’t reachable right now');
    const shown = () => card(w.ctx, w.ctx.issues.get(issue.id), board, OMAR);
    expect([shown().halt, shown().waitsOn]).toEqual([
      { state: 'stuck', why: 'the stop did not reach omar: omar isn’t reachable right now' },
      'stuck',
    ]);
    expect(historyOf(w.ctx, issue.id)[0]).toMatchObject({ kind: 'halt', from: 'requesting', to: 'stuck' });
    await retrying(w.ctx, call);
    expect(shown().halt).toEqual({ state: 'requesting', why: '' });
    await say(w, issue.id, 'stopping', { halt: { state: 'confirming', why: '' } }); // the agent took it this time
    await unreached(w.ctx, call, 'late'); // a stale give-up changes nothing
    expect(shown().halt?.state).toBe('confirming');
  });

  test('an answer that never reached the agent is asked again; a mention run fails in its thread', async () => {
    const { w, board, role } = await setup();
    const issue = await createIssue(w.ctx, person(OMAR), board, { title: 'R', assignee: OMARS, status: role('ready') });
    await say(w, issue.id, 'planning');
    await say(w, issue.id, 'plan_ok', { ask: { kind: 'plan', text: 'ok?' } });
    await decide(w.ctx, person(OMAR), w.ctx.issues.get(issue.id), board, true, '');
    const sent = w.jobs.calls('decide').at(-1);
    if (!sent) throw new Error('no decide');
    expect(card(w.ctx, w.ctx.issues.get(issue.id), board, OMAR).ask).toBeNull();
    await unreached(w.ctx, sent, 'omar isn’t reachable right now');
    expect(card(w.ctx, w.ctx.issues.get(issue.id), board, OMAR)).toMatchObject({
      ask: { kind: 'plan', text: 'Your answer didn’t get through (omar isn’t reachable right now): answer again.' },
      waitsOn: 'you',
    });
    await retrying(w.ctx, sent);
    expect(card(w.ctx, w.ctx.issues.get(issue.id), board, OMAR).ask).toBeNull();
  });
});

describe('the owner’s word to a working run', () => {
  test('the agent owner’s plain comment reaches the run; a colleague’s, or one before work starts, does not', async () => {
    const { w, board, role } = await setup();
    const issue = await createIssue(w.ctx, person(OMAR), board, { title: 'R', assignee: OMARS, status: role('ready') });
    await comment(w.ctx, person(OMAR), issue.id, 'queued still');
    expect(w.jobs.calls('steer')).toHaveLength(0);
    await say(w, issue.id, 'planning');
    await comment(w.ctx, person(SARA), issue.id, 'mine is not his');
    const said = await comment(w.ctx, person(OMAR), issue.id, 'use the v2 API');
    expect(w.jobs.calls('steer')).toEqual([
      {
        call: 'steer',
        agent: 'omar',
        issue: issue.id,
        comment: said.comment.id,
        request: expect.any(String) as string,
        input: { runId: runId(w, issue.id), text: 'use the v2 API', by: `person:${OMAR}` },
      },
    ]);
  });
});

describe('a board whose people merge by hand', () => {
  test('a pull request ready to merge waits on the agent’s owner, on GitHub', async () => {
    const { w, board, role } = await setup();
    const byHand = { ...board, pipeline: await setPipeline(w.ctx, person(SARA), board.id, { merge: 'never' }) };
    const issue = await createIssue(w.ctx, person(OMAR), byHand, {
      title: 'R',
      assignee: OMARS,
      status: role('ready'),
    });
    for (const s of ['planning', 'working', 'pr_open', 'reviewing'] as const) await say(w, issue.id, s);
    await say(w, issue.id, 'merge_ok', {
      pr: { repo: 'acme/app', number: 3, url: 'https://github.com/acme/app/pull/3' },
    });
    expect(card(w.ctx, w.ctx.issues.get(issue.id), byHand, OMAR)).toMatchObject({
      waitsOn: 'you',
      note: 'Ready to merge: merge it on GitHub (https://github.com/acme/app/pull/3).',
    });
    expect(card(w.ctx, w.ctx.issues.get(issue.id), byHand, SARA).waitsOn).toBe('someone');
  });
});

describe('a run that can be resumed', () => {
  async function ended(resumable: 'plan' | 'approved' | '' = 'approved') {
    const made = await setup();
    const issue = await createIssue(made.w.ctx, person(OMAR), made.board, {
      title: 'R',
      assignee: OMARS,
      status: made.role('ready'),
    });
    await say(made.w, issue.id, 'planning');
    await say(made.w, issue.id, 'failed', { detail: 'T3 did not take the go-ahead.', resumable });
    return { ...made, issue };
  }

  test('a failed or stopped run with a chat to go back to is Resume, in its owner’s Needs you alone', async () => {
    const { w, board, issue } = await ended();
    expect(card(w.ctx, w.ctx.issues.get(issue.id), board, OMAR)).toMatchObject({ stage: 'failed', resume: 'approved' });
    expect(resumesOf(w.ctx, ['omar'])).toEqual([
      {
        issue: 'ENG-1',
        board: 'ENG',
        title: issue.title,
        stage: 'failed',
        kind: 'approved',
        agent: 'omar',
        at: w.clock.now,
      },
    ]);
    expect(resumesOf(w.ctx, ['someone-else'])).toEqual([]);
    const { w: w2, issue: issue2 } = await ended('plan');
    await say(w2, issue2.id, 'queued'); // the owner tried again
    await say(w2, issue2.id, 'stopping', { halt: { state: 'requesting', why: '' } });
    await say(w2, issue2.id, 'stopped', { resumable: 'plan', halt: { state: 'halted', why: '' } });
    expect(resumesOf(w2.ctx, ['omar'])).toMatchObject([{ stage: 'stopped', kind: 'plan' }]);
  });

  test('a run with nothing to go back to, or one that goes on, is not listed', async () => {
    const { w, board, issue } = await ended('');
    expect(card(w.ctx, w.ctx.issues.get(issue.id), board, OMAR).resume).toBe('');
    expect(resumesOf(w.ctx, ['omar'])).toEqual([]);
    await refused(resume(w.ctx, person(OMAR), w.ctx.issues.get(issue.id), board), 'Nothing to resume');
  });

  test('Resume asks the agent to go back on the same run; it shows queued at once', async () => {
    const { w, board, issue } = await ended();
    const old = runId(w, issue.id);
    await refused(resume(w.ctx, person(SARA), w.ctx.issues.get(issue.id), board), 'Only omar@');
    expect(await resume(w.ctx, person(OMAR), w.ctx.issues.get(issue.id), board)).toContain('Resumed');
    const call = w.jobs.calls('startRun').at(-1);
    // the issue's own id and its earlier runs: the chat to go back to is found even if Linear renamed the issue
    expect(call?.call === 'startRun' && call.input).toMatchObject({
      resume: true,
      issue: { id: issue.id },
      runId: old,
      earlier: [],
    });
    // a resume goes by the run's id: the same run, shown queued until its agent reports it started
    expect(runOf(w.ctx, w.ctx.issues.get(issue.id))).toMatchObject({ id: old, stage: 'queued', attempt: 2 });
    expect(w.ctx.runs.reported(old)?.stage).toBe('failed');
    expect(resumesOf(w.ctx, ['omar'])).toEqual([]);
  });

  test('Start does not ask the agent to resume; Dismiss leaves the run as it is and takes it out of Needs you', async () => {
    const { w, board, issue } = await ended();
    expect(() => dismissResume(w.ctx, person(SARA), w.ctx.issues.get(issue.id))).toThrow('Only omar@');
    expect(dismissResume(w.ctx, person(OMAR), w.ctx.issues.get(issue.id))).toContain('Dismissed');
    expect(resumesOf(w.ctx, ['omar'])).toEqual([]);
    expect(card(w.ctx, w.ctx.issues.get(issue.id), board, OMAR)).toMatchObject({ stage: 'failed', resume: '' });
    await start(w.ctx, person(OMAR), w.ctx.issues.get(issue.id), board);
    const call = w.jobs.calls('startRun').at(-1);
    expect(call?.call === 'startRun' && call.input).toMatchObject({ resume: false });
  });

  test('a later report of the same run keeps what it can resume to, and a dismissed run stays dismissed', async () => {
    const { w, board, issue } = await ended();
    dismissResume(w.ctx, person(OMAR), w.ctx.issues.get(issue.id));
    await say(w, issue.id, 'failed', { detail: 'T3 did not take the go-ahead.' });
    expect(runOf(w.ctx, w.ctx.issues.get(issue.id))).toMatchObject({ resumeTo: 'work', dismissed: true });
    await say(w, issue.id, 'failed', { resumable: 'approved' });
    expect(card(w.ctx, w.ctx.issues.get(issue.id), board, OMAR).resume).toBe('');
  });
});

describe('the issue an agent reads for its run (the link’s issue call)', () => {
  test('the agent that has a run of it gets it as it is now; another agent, or an issue unknown to Docket, gets none', async () => {
    const { w, board, role } = await setup();
    const issue = await createIssue(w.ctx, person(OMAR), board, {
      title: 'Fix login',
      assignee: OMARS,
      status: role('ready'),
    });
    await say(w, issue.id, 'planning');
    const omar = linkHandlers(w, 'omar');
    const first = await omar.issue({ id: issue.id });
    expect(first.issue).toMatchObject({ id: issue.id, title: 'Fix login', board: { id: board.id, key: board.key } });
    expect(toDocket.issue.output.safeParse(first).success).toBe(true);
    await editIssue(w.ctx, person(OMAR), issue.id, { title: 'Fix signup' });
    expect((await omar.issue({ id: issue.id })).issue?.title).toBe('Fix signup');
    expect(await linkHandlers(w, 'sara').issue({ id: issue.id })).toEqual({ issue: null });
    expect(await omar.issue({ id: 'no-such-issue' })).toEqual({ issue: null });
  });
});
