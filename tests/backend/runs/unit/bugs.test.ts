// One named regression per Docket bug the state machines were built to rule out (the design doc's §6), on the core's
// fake services. The companion's and the hub's halves live with their code.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { SEND_BACKS } from '#backend/src/features/runs/machine.ts';
import { decide, startRun, stopRun } from '#backend/src/features/runs/utils/owner-events.ts';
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
const nudge = { runId: 'run1', ask: 'stalled', yes: true, by: 'owner' } as const;

// The run working in t1, its plan OK'd and its go-ahead sent.
async function working(w: World): Promise<void> {
  await approved(w);
  await w.look();
  expect(w.stage()).toBe('working');
}

describe('Docket bugs', () => {
  test('bug 1: a go-ahead sent into a restarting T3 waits for it, on the same chat; the run never fails', async () => {
    const w = await world();
    await approved(w);
    w.t3.restart(90); // down for a minute and a half, just as the go-ahead goes
    await w.later('5 minutes');
    expect(w.stage()).toBe('working');
    expect(goAheads(w).map((m) => m.thread)).toEqual(['t1']);
    expect(w.t3.chats).toHaveLength(1);
    await w.do('start', startRun(dispatch())); // Docket sending the run again changes nothing
    await w.look();
    expect([w.t3.chats.length, goAheads(w).length]).toEqual([1, 1]);
  });

  test('bug 2: every report says when in epoch ms (atMs), never seconds', async () => {
    const w = await world();
    await w.do('start', startRun(dispatch()));
    await w.look();
    await w.do('stop', stopRun('run1', 'owner'));
    await w.later('1 minute');
    for (const r of w.link.got) {
      expect(r).not.toHaveProperty('at');
      expect(Math.abs(r.atMs - w.nowMs())).toBeLessThan(5 * 60_000);
    }
    expect(w.link.last()?.halt?.state).toBe('halted');
  });

  test('bug 3: what a run can be resumed to and why it picked its repository reach Docket', async () => {
    const w = await world();
    await approved(w);
    expect(w.link.got.find((r) => r.stage === 'planning')).toHaveProperty('picked', '');
    await w.do('stop', stopRun('run1', 'owner'));
    await w.later('1 minute');
    expect(w.link.last()).toMatchObject({ stage: 'stopped', resumable: 'approved' });
  });

  test('bug 4: a turn a restart cut is told to carry on, not to hand over now, and a half-done PR it opens is sent back', async () => {
    const w = await world();
    await working(w);
    w.t3.restart();
    await w.later('2 minutes');
    const carryOn = w.t3.sent('t1').at(-1) ?? '';
    expect(carryOn).toStartWith('Your last turn was cut off because T3 restarted. Carry on exactly where you left off');
    expect(carryOn).toContain('only once the work is really done');
    expect(w.t3.sent('t1').some((m) => m.startsWith('Docket is waiting'))).toBe(false);
    w.hand('t1', 'card.json', { pr: 'acme/app#12', pr_url: PR.pr_url, steps: [{ step: 1, done: true }] });
    await w.look();
    expect(w.stage()).toBe('working');
    expect(w.link.stages()).not.toContain('pr_open');
  });

  test('bug 5: a hand-over that leaves plan steps out is sent back with them, then its owner is asked', async () => {
    const w = await world();
    await working(w);
    const half = { pr: 'acme/app#12', pr_url: PR.pr_url, steps: [{ step: 1, done: true }] };
    for (let n = 0; n < SEND_BACKS; n += 1) {
      w.hand('t1', 'card.json', half);
      await w.look();
      expect(w.stage()).toBe('working');
      const back = w.t3.sent('t1').at(-1) ?? '';
      expect(back).toContain('- 2. Fix it');
      expect(back).toContain('- 3. Test it');
    }
    w.hand('t1', 'card.json', half);
    await w.look();
    expect(w.stage()).toBe('blocked');
    expect(w.link.lastAsk()?.text).toContain('The hand-over still leaves out: 2. Fix it; 3. Test it');
    const moved = {
      ...half,
      steps: [...half.steps, { step: 2, done: true }, { step: 3, moved: 'AGE-9', why: 'needs a device' }],
    };
    await w.do('decide', decide({ runId: 'run1', ask: 'question', yes: true, by: 'owner', text: 'finish it' }));
    await w.look(); // the answer reaches the chat
    w.hand('t1', 'card.json', moved);
    await w.look();
    expect(w.stage()).toBe('reviewing');
    expect(w.link.got.find((r) => r.stage === 'pr_open')?.detail).toContain('Moved: 3 to AGE-9');
  });

  test('bug 8: Resume of a run stopped in review reviews again; it never goes back to work', async () => {
    const w = await world();
    await toReview(w);
    expect(w.stage()).toBe('reviewing');
    await w.do('stop', stopRun('run1', 'owner'));
    await w.later('1 minute');
    expect(w.link.last()).toMatchObject({ stage: 'stopped', resumable: 'review' });
    const sent = w.t3.messages.length;
    await w.do('start', startRun(dispatch({ runId: 'run2', resume: true })));
    await w.look();
    expect(w.stage('run2')).toBe('reviewing');
    expect(w.link.stages('run2')).not.toContain('working');
    expect(goAheads(w).slice(1)).toEqual([]); // no new go-ahead into the work chat
    expect(w.t3.messages.slice(sent).every((m) => m.thread !== 't1')).toBe(true);
  });

  test('bug 9: reports owed while the link was down reach Docket once each, in order', async () => {
    const w = await world();
    w.link.down = true;
    await approved(w);
    await w.look(); // the go-ahead reaches the chat
    w.hand('t1', 'card.json', PR);
    await w.later('2 minutes');
    expect(w.link.got).toEqual([]);
    w.link.down = false;
    await w.later('5 minutes');
    const seqs = w.link.got.map((r) => r.seq ?? 0);
    expect(seqs).toEqual(seqs.toSorted((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(w.link.stages().slice(0, 2)).toEqual(['queued', 'planning']);
    expect(w.link.last()?.stage).toBe('reviewing');
  });

  test('bug 11: a plan that needs more PRs splits on its OK: the run does part 1, the rest become sub-issues once', async () => {
    const w = await world();
    await w.do('start', startRun(dispatch({}, { plans: 'always' })));
    await w.look();
    const parts = [
      { title: 'The redirect', steps: [1, 2] },
      { title: 'Its tests', steps: [3] },
    ];
    w.hand('t1', 'card.json', { ...PLAN, parts });
    await w.look();
    expect(w.link.lastAsk()?.text).toContain('In 2 pull requests');
    await w.do('decide', decide({ runId: 'run1', ask: 'plan', yes: true, by: 'owner' }));
    await w.look();
    expect(w.link.splits).toHaveLength(1);
    expect(w.link.splits[0]?.parts.map((p) => [p.key, p.title])).toEqual([['run1-part-2', 'Its tests']]);
    expect(w.facts()?.subIssues).toEqual(['AGE-10']);
    w.hand('t1', 'card.json', {
      ...PR,
      steps: [
        { step: 1, done: true },
        { step: 2, done: true },
      ],
    }); // part 1 is whole
    await w.look();
    expect(w.stage()).toBe('reviewing');
    expect(w.link.splits).toHaveLength(1);
  });

  test('bug 12: a chat its owner stopped in T3 is final: nothing reminds, continues or nudges it until they do', async () => {
    const w = await world();
    await working(w);
    w.t3.ownerStops('t1');
    await w.look();
    const sent = w.t3.messages.length;
    await w.later('3 hours');
    expect(w.t3.messages.length).toBe(sent);
    expect(w.loaded()?.snapshot.context.hold).toBe('owner');
    expect(w.link.lastAsk()?.text).toContain('You stopped the chat in T3');
    await w.do('decide', decide(nudge));
    await w.look();
    expect(w.t3.sent('t1').at(-1)).toStartWith('Continue:');
  });

  test('bug 12: the review chat its owner stopped is never sent a review-again by the run', async () => {
    const w = await world();
    await toReview(w);
    w.t3.ownerStops('t2');
    await w.look();
    const sent = w.t3.messages.length;
    await w.later('3 hours');
    expect(w.t3.messages.length).toBe(sent);
    expect(w.loaded()?.snapshot.context.hold).toBe('owner');
  });
});
