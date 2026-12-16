// A run sticks to its chat: what T3 refuses is sent again on the same chat under the same key (never a new chat), a
// run started again goes back to the chat that holds its plan, and an over run says what it can be resumed to.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { effects, runs } from '#tests/support/accounts/tables.ts';
import { drain, RETRY_MS } from '#backend/src/features/runs/utils/effects.ts';
import { decide, reportResumables, startRun, stopRun } from '#backend/src/features/runs/utils/owner-events.ts';
import { tick } from '#backend/src/features/runs/utils/reconcile.ts';
import { approved, toReview } from '#tests/support/accounts/flows.ts';
import { dispatch, loudLog, PLAN, PR, quietLog, World } from '#tests/support/accounts/world.ts';

const worlds: World[] = [];
beforeAll(quietLog);
afterAll(loudLog);
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});

async function world(): Promise<World> {
  const w = await World.open();
  worlds.push(w);
  return w;
}

const goAheads = (w: World) => w.t3.messages.filter((m) => m.text.startsWith('Go: the plan is approved'));
const asks = (w: World, kind: string, runId = 'run1') =>
  w.link.got.filter((r) => r.runId === runId && r.ask?.kind === kind);
const details = (w: World) => w.link.got.map((r) => r.detail);
const down = (n: number) => Array.from({ length: n }, () => 'T3 is down');
// every try an effect gets before it holds its run: the first and one after each wait
const TRIES = RETRY_MS.length + 1;

describe('a run sticks to its chat', () => {
  test('the plan ask reaches the owner once, and approving it does not ask again', async () => {
    const w = await world();
    await approved(w);
    await w.look();
    expect(asks(w, 'plan')).toHaveLength(1);
    expect(asks(w, 'plan')[0]?.ask?.text).toContain('Fix it');
    expect(w.link.last()?.ask).toBeUndefined();
  });

  test('a go-ahead T3 refuses is sent again on the same chat, and the card says why each time', async () => {
    const w = await world();
    await approved(w);
    w.t3.refusals = ['T3 is restarting', 'No running T3 Code server'];
    await w.later('1 minute');
    expect(goAheads(w).map((m) => m.thread)).toEqual(['t1']);
    expect(w.t3.chats).toHaveLength(1);
    expect(
      details(w).some((s) => s.includes('T3 did not take the go-ahead: send a message: T3 is restarting (try 1')),
    ).toBe(true);
    expect(details(w).some((s) => s.includes('No running T3 Code server (try 2'))).toBe(true);
    w.hand('t1', 'card.json', PR);
    await w.look();
    expect(w.stage()).toBe('reviewing');
    expect(goAheads(w)).toHaveLength(1);
  });

  test('a send that landed but errored (a timeout) is not sent twice', async () => {
    const w = await world();
    await approved(w);
    w.t3.refusals = ['t3 timed out'];
    w.t3.landsAnyway = true;
    await w.later('1 minute');
    expect(details(w).some((s) => s.includes('t3 timed out'))).toBe(true);
    expect(goAheads(w)).toHaveLength(1);
    w.hand('t1', 'card.json', PR);
    await w.look();
    expect(w.stage()).toBe('reviewing');
  });

  test('an effect a crash left pending after its send landed is done without sending again', async () => {
    const w = await world();
    await approved(w);
    await w.look();
    const sent = w.outbox().find((r) => r.effect.effect === 'goAhead');
    expect(sent?.state).toBe('done');
    // Accounts died between T3 taking the message and the row saying so
    w.deps.db
      .update(effects)
      .set({ state: 'pending' })
      .where(eq(effects.id, sent?.id ?? 0))
      .run();
    await w.do('effects', drain('run1', 't3'));
    expect(goAheads(w)).toHaveLength(1);
    expect(w.outbox().find((r) => r.id === sent?.id)?.state).toBe('done');
    expect(w.t3.chats).toHaveLength(1);
  });

  test('a send that keeps failing holds the run with its chat and asks once; a Nudge sends it again', async () => {
    const w = await world();
    await approved(w);
    w.t3.refusals = down(TRIES);
    await w.later('10 minutes');
    expect(w.stage()).toBe('working');
    expect(w.t3.chats).toHaveLength(1);
    expect(goAheads(w)).toHaveLength(0);
    expect(w.outbox().find((r) => r.effect.effect === 'goAhead')?.state).toBe('held');
    expect(asks(w, 'stalled')).toHaveLength(1);
    expect(asks(w, 'stalled')[0]?.ask?.text).toContain('T3 did not take the go-ahead: send a message: T3 is down');
    expect(asks(w, 'stalled')[0]?.ask?.text).toContain('Nudge to try again');
    await w.do('decide', decide({ runId: 'run1', ask: 'stalled', yes: true, by: 'owner' }));
    await w.look();
    expect(goAheads(w).map((m) => m.thread)).toEqual(['t1']);
    expect(asks(w, 'stalled')).toHaveLength(1);
    w.hand('t1', 'card.json', PR);
    await w.look();
    expect(w.stage()).toBe('reviewing');
    expect(w.t3.chats).toHaveLength(2); // its own and the review chat, no other
  });

  test('findings T3 will not take hold the run in fixing, with the work chat kept', async () => {
    const w = await world();
    await toReview(w);
    w.t3.refusals = down(TRIES);
    w.hand('t2', 'review.json', {
      verdict: 'changes',
      summary: 'no',
      findings: [{ title: 'x', path: 'a', line: 1, body: 'b' }],
    });
    await w.later('10 minutes');
    expect(w.stage()).toBe('fixing');
    expect(w.t3.chats).toHaveLength(2);
    expect(w.chats().work).toBe('t1');
    expect(w.outbox().find((r) => r.effect.effect === 'findings')?.state).toBe('held');
    expect(asks(w, 'stalled')).toHaveLength(1);
  });

  test("a stopped run's retry, a new run of the issue, goes back to the chat that holds the approved plan", async () => {
    const w = await world();
    await approved(w);
    w.t3.refusals = down(TRIES);
    await w.later('10 minutes'); // held
    await w.do('decide', decide({ runId: 'run1', ask: 'stalled', yes: false, by: 'owner' })); // the owner stops it
    await w.later('1 minute');
    expect(w.stage()).toBe('stopped');
    await w.do('start', startRun(dispatch({ runId: 'run2' }, { plans: 'always' })));
    await w.look();
    expect(w.t3.chats).toHaveLength(1); // no new chat
    expect(w.facts('run2')).toMatchObject({ plan: PLAN.plan, approved: true });
    expect(w.chats('run2').work).toBe('t1');
    expect(w.link.got.filter((r) => r.runId === 'run2' && r.ask)).toEqual([]); // its OK is not asked again
    expect(w.stage('run2')).toBe('working');
    expect(w.t3.messages.at(-1)).toMatchObject({ thread: 't1' });
    w.hand('t1', 'card.json', PR, 'run2');
    await w.look();
    expect(w.stage('run2')).toBe('reviewing');
    expect(w.t3.chats.filter((c) => c.thread !== w.chats('run2').review)).toHaveLength(1);
  });

  test('a run from before approvals were kept, failed on its go-ahead, is taken back as approved; one only stopped asks once', async () => {
    const w = await world();
    await approved(w);
    await w.do('stop', stopRun('run1', 'owner'));
    await w.later('1 minute');
    const legacy = (runId: string, ended: string) => {
      const facts = { ...w.facts(runId), approved: false, ended };
      w.deps.db.update(runs).set({ facts }).where(eq(runs.runId, runId)).run();
    };
    legacy('run1', 'T3 did not take the go-ahead.');
    await w.do('start', startRun(dispatch({ runId: 'run2' }, { plans: 'always' })));
    await w.look();
    expect(w.facts('run2')).toMatchObject({ approved: true });
    expect(w.chats('run2').work).toBe('t1');
    expect(w.chats('run1').work).toBe(''); // the chat is run2's now
    expect(w.stage('run2')).toBe('working');
    expect(w.link.got.filter((r) => r.runId === 'run2' && r.ask)).toEqual([]);

    await w.do('stop', stopRun('run2', 'owner'));
    await w.later('1 minute');
    legacy('run2', 'stopped by owner'); // its plan was never OK'd
    await w.do('start', startRun(dispatch({ runId: 'run3' }, { plans: 'always' })));
    await w.look();
    expect(w.facts('run3')).toMatchObject({ approved: false });
    expect(w.chats('run3').work).toBe('t1');
    expect(w.stage('run3')).toBe('plan_ok');
    expect(asks(w, 'plan', 'run3')).toHaveLength(1);
    expect(w.t3.chats).toHaveLength(1);
  });

  test('a declined plan is never taken back, and a chat T3 no longer has is not either', async () => {
    const w = await world();
    await w.do('start', startRun(dispatch({}, { plans: 'always' })));
    await w.look();
    w.hand('t1', 'card.json', PLAN);
    await w.look();
    await w.do('decide', decide({ runId: 'run1', ask: 'plan', yes: false, by: 'owner' }));
    await w.later('1 minute');
    await w.do('start', startRun(dispatch({ runId: 'run2' }, { plans: 'always' })));
    await w.look();
    expect(w.chats('run2').work).toBe('t2'); // a new chat plans again
    w.hand('t2', 'card.json', PLAN, 'run2');
    await w.look();
    await w.do('stop', stopRun('run2', 'owner'));
    await w.later('1 minute');
    w.t3.archive('t2'); // T3 has it no more
    await w.do('start', startRun(dispatch({ runId: 'run3' }, { plans: 'always' })));
    await w.look();
    expect(w.chats('run3').work).toBe('t3');
  });

  test('a chat another run went back to is not stopped by the run that was over', async () => {
    const w = await world();
    await approved(w);
    await w.look();
    await w.do('stop', stopRun('run1', 'owner')); // its stop is owed, not done yet
    await w.do('start', startRun(dispatch({ runId: 'run2' }, { plans: 'always' })));
    await w.do('tick', tick('run2')); // run2 goes back to t1 first
    expect(w.chats('run2').work).toBe('t1');
    await w.later('1 minute'); // run1's stop: t1 is run2's now
    expect(w.t3.stops).toEqual([]);
    expect(w.stage('run1')).toBe('stopped');
  });

  test('a run that is over says whether its issue has a chat to go back to, and whether its plan was approved', async () => {
    const w = await world();
    await approved(w);
    await w.do('stop', stopRun('run1', 'owner'));
    await w.later('1 minute');
    expect(w.link.got.findLast((r) => r.stage === 'stopping')?.resumable).toBe('approved');
    expect(w.link.got.findLast((r) => r.stage === 'stopped')?.resumable).toBe('approved');

    const early = await world();
    await early.do('start', startRun(dispatch()));
    await early.do('stop', stopRun('run1', 'owner')); // before any chat or plan
    await early.deliver();
    expect(early.link.got.findLast((r) => r.stage === 'stopping')?.resumable).toBe('');
  });

  test('when Docket connects, the newest over run of each issue says what it can go back to', async () => {
    const w = await world();
    await approved(w);
    await w.do('stop', stopRun('run1', 'owner'));
    await w.later('1 minute');
    await w.do('start', startRun(dispatch({ runId: 'run2' })));
    await w.do('stop', stopRun('run2', 'owner'));
    await w.later('1 minute');
    w.link.got.length = 0;
    await w.do('resumables', reportResumables());
    await w.deliver();
    expect(w.link.got.map((r) => [r.runId, r.stage, r.resumable])).toEqual([['run2', 'stopped', 'approved']]);
  });

  test('a Resume goes back to the chat and its approved plan; with no chat to go back to it fails and starts none', async () => {
    const w = await world();
    await approved(w);
    await w.do('stop', stopRun('run1', 'owner'));
    await w.later('1 minute');
    await w.do('start', startRun(dispatch({ runId: 'run2', resume: true }, { plans: 'always' })));
    await w.look();
    expect(w.facts('run2')).toMatchObject({ approved: true });
    expect(w.chats('run2').work).toBe('t1');
    expect(w.stage('run2')).toBe('working');
    expect(w.t3.chats).toHaveLength(1);

    const none = await world();
    await none.do('start', startRun(dispatch({ resume: true })));
    await none.look();
    expect(none.stage()).toBe('failed');
    expect(none.facts()?.ended).toContain('Nothing to resume');
    expect(none.t3.chats).toEqual([]);
  });

  test('a Resume finds the chat of a run started under the issue’s old identifier, and keeps its branch', async () => {
    const w = await world();
    const first = dispatch({}, { plans: 'always' });
    await approved(w, { ...first, issue: { ...first.issue, id: 'issue-1' } });
    const branch = w.facts('run1')?.branch;
    expect(branch).toBe('docket/age-1-fix-login');
    await w.do('stop', stopRun('run1', 'owner'));
    await w.later('1 minute');
    // Linear renamed AGE-1 to AGE-77 meanwhile; Docket names the issue's earlier runs
    const renamed = { ...first.issue, id: 'issue-1', identifier: 'AGE-77', url: 'https://hub.example/docket/AGE-77' };
    await w.do('start', startRun(dispatch({ runId: 'run2', resume: true, issue: renamed, earlier: ['run1'] })));
    await w.look();
    expect(w.facts('run2')).toMatchObject({ approved: true, branch });
    expect(w.chats('run2').work).toBe('t1');
    expect(w.stage('run2')).toBe('working');
    expect(w.t3.chats).toHaveLength(1);
    expect(w.t3.messages.at(-1)?.text).toContain(`branch ${branch}`);

    // another issue that once had the same identifier is not this one's
    const other = await world();
    await approved(other, { ...first, issue: { ...first.issue, id: 'issue-2' } });
    await other.do('stop', stopRun('run1', 'owner'));
    await other.later('1 minute');
    await other.do(
      'start',
      startRun(dispatch({ runId: 'run2', resume: true, issue: { ...first.issue, id: 'issue-3' } })),
    );
    await other.look();
    expect(other.stage('run2')).toBe('failed');
  });

  test('a chat T3 will not start yet (it is restarting) is tried again; one it never starts holds the run, never fails it', async () => {
    const w = await world();
    w.t3.refusals = ['No running T3 Code server', 'No running T3 Code server'];
    await w.do('start', startRun(dispatch()));
    await w.later('1 minute');
    expect(w.stage()).toBe('planning');
    expect(w.t3.chats).toHaveLength(1);
    expect(details(w).some((s) => s.includes('No running T3 Code server (try 1'))).toBe(true);

    const never = await world();
    never.t3.refusals = down(TRIES);
    await never.do('start', startRun(dispatch()));
    await never.later('10 minutes');
    expect(never.stage()).toBe('planning');
    expect(never.t3.chats).toEqual([]);
    expect(asks(never, 'stalled')[0]?.ask?.text).toContain('T3 did not take the new chat');
    await never.do('decide', decide({ runId: 'run1', ask: 'stalled', yes: true, by: 'owner' }));
    await never.look();
    expect(never.t3.chats).toHaveLength(1); // the same key: one chat
  });
});
