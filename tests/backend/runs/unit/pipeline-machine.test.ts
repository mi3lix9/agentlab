import { describe, expect, test } from 'bun:test';
import { createActor } from 'xstate';
import {
  agreesWithStages,
  askOf,
  haltOf,
  move,
  moves,
  pipeline,
  restore,
  save,
  stageOf,
  step,
  stuckOf,
  type PipelineEvent,
  type PipelineSettings,
} from '#backend/src/features/runs/machine.ts';
import { CHAT_STAGES, HALT_CHECKS, HALT_TRIES, STAGES } from '@agentlab/core/docket-model';

const SETTINGS: PipelineSettings = { plans: 'risky', merge: 'ask', rounds: 3 };

function run(events: PipelineEvent[], settings: Partial<PipelineSettings> = {}) {
  const actor = createActor(pipeline, { input: { settings: { ...SETTINGS, ...settings } } }).start();
  for (const e of events) actor.send(e);
  return actor.getSnapshot();
}

// n stops of a run's chats that T3 refused, the nth saying `no n`
function refused(n: number): PipelineEvent[] {
  return Array.from({ length: n }, (_, i) => ({ type: 'interrupt_failed', why: `no ${i + 1}` }));
}

// a stop T3 took, then HALT_CHECKS reads that still see the chat running
function unsettled(): PipelineEvent[] {
  const reads = Array.from({ length: HALT_CHECKS }, (): PipelineEvent => ({ type: 'still_running', why: 'running' }));
  return [{ type: 'interrupt_sent', why: 'took it' }, ...reads];
}

const SAW = "T3 shows the chat's run settled (status interrupted)";
const SETTLED: PipelineEvent = { type: 'chats_settled', why: SAW };

describe('the pipeline machine', () => {
  test('every move it makes is one the stages allow, and it knows every stage', () => {
    expect(agreesWithStages()).toBe(true);
    const states = new Set(Object.keys(pipeline.config.states ?? {}));
    expect(states).toEqual(new Set(Object.keys(STAGES)));
    expect(moves().length).toBeGreaterThan(20);
    expect(moves()).toContainEqual(['stopping', 'stopped']); // from within its states, on T3 seen settled
  });

  test('the whole run: plan, work, PR, review, a fix round, review, merge after the OK', () => {
    const snap = run([
      { type: 'begin' },
      { type: 'planned', risky: false },
      { type: 'pr_opened' },
      { type: 'review_started' },
      { type: 'reviewed', verdict: 'changes' },
      { type: 'fixed' },
      { type: 'reviewed', verdict: 'approve' },
    ]);
    expect(stageOf(snap)).toBe('merge_ok');
    expect(askOf(snap)).toBe('merge');
    expect(snap.context.rounds).toBe(1);
    const done = run([
      { type: 'begin' },
      { type: 'planned', risky: false },
      { type: 'pr_opened' },
      { type: 'review_started' },
      { type: 'reviewed', verdict: 'approve' },
      { type: 'merge_answer', yes: true },
      { type: 'merged' },
    ]);
    expect(stageOf(done)).toBe('merged');
    expect(done.status).toBe('done');
  });

  test('a risky plan waits for the OK; plans "always" always waits, "never" never', () => {
    expect(stageOf(run([{ type: 'begin' }, { type: 'planned', risky: true }]))).toBe('plan_ok');
    expect(askOf(run([{ type: 'begin' }, { type: 'planned', risky: true }]))).toBe('plan');
    expect(stageOf(run([{ type: 'begin' }, { type: 'planned', risky: false }], { plans: 'always' }))).toBe('plan_ok');
    expect(stageOf(run([{ type: 'begin' }, { type: 'planned', risky: true }], { plans: 'never' }))).toBe('working');
  });

  test('declining a plan stops the run; asking for a change plans again', () => {
    const asked = [{ type: 'begin' }, { type: 'planned', risky: true }] as PipelineEvent[];
    expect(stageOf(run([...asked, { type: 'plan_answer', yes: false, change: false }]))).toBe('stopping');
    expect(stageOf(run([...asked, { type: 'plan_answer', yes: false, change: true }]))).toBe('planning');
    expect(stageOf(run([...asked, { type: 'plan_answer', yes: true, change: false }]))).toBe('working');
  });

  test('an approval goes to the merge only with no open finding and CI not failing; else it is a fix round', () => {
    const review = [
      { type: 'begin' },
      { type: 'planned', risky: false },
      { type: 'pr_opened' },
      { type: 'review_started' },
    ] as PipelineEvent[];
    const clean = run([...review, { type: 'reviewed', verdict: 'approve', open: 0, ciFailing: false }]);
    expect(stageOf(clean)).toBe('merge_ok');
    for (const event of [
      { type: 'reviewed', verdict: 'approve', open: 1 },
      { type: 'reviewed', verdict: 'approve', open: 0, ciFailing: true },
    ] as PipelineEvent[]) {
      const snap = run([...review, event]);
      expect(stageOf(snap)).toBe('fixing');
      expect(snap.context.rounds).toBe(1);
      expect(askOf(snap)).toBeNull();
      expect(stageOf(run([...review, event], { rounds: 0 }))).toBe('blocked'); // none left: its owner is asked
    }
  });

  test('every fix, also one for CI after an approval, goes back to reviewing and owes a new review', () => {
    const fixing = [
      { type: 'begin' },
      { type: 'planned', risky: false },
      { type: 'pr_opened' },
      { type: 'review_started' },
      { type: 'reviewed', verdict: 'approve', ciFailing: true },
    ] as PipelineEvent[];
    expect(step(run(fixing), { type: 'fixed' })[1].map((e) => e.effect)).toEqual(['startReview']);
    expect(stageOf(run([...fixing, { type: 'fixed' }]))).toBe('reviewing');
  });

  test('after the fix rounds it blocks and asks, and the answer starts a new fix round', () => {
    const review = [
      { type: 'begin' },
      { type: 'planned', risky: false },
      { type: 'pr_opened' },
      { type: 'review_started' },
    ] as PipelineEvent[];
    const loop = [{ type: 'reviewed', verdict: 'changes' }, { type: 'fixed' }] as PipelineEvent[];
    const snap = run([...review, ...loop, { type: 'reviewed', verdict: 'changes' }], { rounds: 1 });
    expect(stageOf(snap)).toBe('blocked');
    expect(askOf(snap)).toBe('question');
    const answered = run([...review, ...loop, { type: 'reviewed', verdict: 'changes' }, { type: 'answered' }], {
      rounds: 1,
    });
    expect(stageOf(answered)).toBe('fixing');
    expect(answered.context.rounds).toBe(0);
  });

  test('a question goes back to where it was asked', () => {
    expect(stageOf(run([{ type: 'begin' }, { type: 'question' }, { type: 'answered' }]))).toBe('planning');
    const working = [{ type: 'begin' }, { type: 'planned', risky: false }] as PipelineEvent[];
    expect(stageOf(run([...working, { type: 'question' }, { type: 'answered' }]))).toBe('working');
  });

  test('auto-merge needs the low_risk setting, a low-risk check and a plan that was not risky', () => {
    const toMerge = [
      { type: 'begin' },
      { type: 'planned', risky: false },
      { type: 'pr_opened' },
      { type: 'review_started' },
      { type: 'reviewed', verdict: 'approve' },
    ] as PipelineEvent[];
    expect(stageOf(run([...toMerge, { type: 'auto_merge', lowRisk: true }], { merge: 'low_risk' }))).toBe('merging');
    expect(stageOf(run([...toMerge, { type: 'auto_merge', lowRisk: false }], { merge: 'low_risk' }))).toBe('merge_ok');
    expect(stageOf(run([...toMerge, { type: 'auto_merge', lowRisk: true }], { merge: 'ask' }))).toBe('merge_ok');
    expect(askOf(run(toMerge, { merge: 'low_risk' }))).toBeNull();
  });

  test('no right to merge goes back to merge_ok, a merge on GitHub ends it; a no leaves it open', () => {
    const toMerge = [
      { type: 'begin' },
      { type: 'planned', risky: false },
      { type: 'pr_opened' },
      { type: 'review_started' },
      { type: 'reviewed', verdict: 'approve' },
    ] as PipelineEvent[];
    const failed = run([...toMerge, { type: 'merge_answer', yes: true }, { type: 'merge_failed' }]);
    expect(stageOf(failed)).toBe('merge_ok');
    expect(stageOf(run([...toMerge, { type: 'merge_answer', yes: false }]))).toBe('merge_ok');
    expect(stageOf(run([...toMerge, { type: 'merged' }]))).toBe('merged');
  });

  test('a stop asked for is stopping; stopped only once T3 was seen to settle its chats', () => {
    const stopping = run([{ type: 'begin' }, { type: 'stop' }]);
    expect(stageOf(stopping)).toBe('stopping');
    const sent = move(stopping, { type: 'interrupt_sent', why: 'T3 took the stop for the chat' });
    expect(stageOf(sent)).toBe('stopping'); // T3 taking the stop is not the chat seen stopped
    const stopped = move(sent, SETTLED);
    expect([stageOf(stopped), haltOf(stopped), stopped.context.haltWhy]).toEqual(['stopped', 'halted', SAW]);
    for (const e of [...refused(1), ...unsettled(), SETTLED, { type: 'stop' } as const])
      expect(stopped.can(e)).toBe(false);
  });

  test('a stopped or failed run can only be queued again, as the next attempt', () => {
    const stopped = run([{ type: 'begin' }, { type: 'stop' }, SETTLED]);
    expect(stageOf(stopped)).toBe('stopped');
    const again = run([{ type: 'begin' }, { type: 'stop' }, SETTLED, { type: 'begin' }, { type: 'requeue' }]);
    expect(stageOf(again)).toBe('queued');
    expect(again.context.attempt).toBe(2);
    expect(stageOf(run([{ type: 'fail' }, { type: 'requeue' }]))).toBe('queued');
  });

  test('a stopped, failed or declined run halts its chats: requesting, confirming, then halted when T3 shows it', () => {
    const stop = run([{ type: 'begin' }, { type: 'stop' }]);
    expect(haltOf(stop)).toBe('requesting');
    const sent = move(stop, { type: 'interrupt_sent', why: 'T3 took the stop for the chat' });
    expect([haltOf(sent), sent.context.halts, sent.context.checks]).toEqual(['confirming', 1, 0]);
    const halted = move(sent, SETTLED);
    expect([stageOf(halted), haltOf(halted), halted.context.haltWhy]).toEqual(['stopped', 'halted', SAW]);
    const failed = run([{ type: 'begin' }, { type: 'fail' }, { type: 'interrupt_sent', why: '' }, SETTLED]);
    expect([stageOf(failed), haltOf(failed)]).toEqual(['failed', 'halted']);
    // nothing was running when it was read: settled, with no stop sent
    expect(haltOf(run([{ type: 'begin' }, { type: 'stop' }, SETTLED]))).toBe('halted');
    const declined = run([
      { type: 'begin' },
      { type: 'planned', risky: true },
      { type: 'plan_answer', yes: false, change: false },
    ]);
    expect([stageOf(declined), haltOf(declined)]).toEqual(['stopping', 'requesting']);
    expect(haltOf(run([{ type: 'begin' }]))).toBeNull();
  });

  test('a sent stop is never taken for a stopped chat: only a read of T3 that sees it settled halts it', () => {
    const sent = run([{ type: 'begin' }, { type: 'stop' }, { type: 'interrupt_sent', why: '' }]);
    expect(sent.can({ type: 'interrupt_sent', why: '' })).toBe(false);
    const read = move(sent, { type: 'still_running', why: 'T3 still shows running: the chat (status running)' });
    expect([haltOf(read), read.context.checks, read.context.haltWhy]).toEqual([
      'confirming',
      1,
      'T3 still shows running: the chat (status running)',
    ]);
    expect(haltOf(move(read, SETTLED))).toBe('halted');
    // HALT_CHECKS reads that still see it running: another stop is requested, counted
    const again = run([{ type: 'begin' }, { type: 'stop' }, ...unsettled()]);
    expect([haltOf(again), again.context.halts, again.context.checks]).toEqual(['requesting', 1, HALT_CHECKS]);
    expect(again.can({ type: 'still_running', why: '' })).toBe(false);
    const next = move(again, { type: 'interrupt_sent', why: '' });
    expect([haltOf(next), next.context.halts, next.context.checks]).toEqual(['confirming', 2, 0]);
  });

  test('HALT_TRIES stops, sent or refused, that did not settle its chats leave the run stuck with what it saw', () => {
    const once = run([{ type: 'begin' }, { type: 'stop' }, ...refused(1)]);
    expect([haltOf(once), once.context.halts, once.context.haltWhy]).toEqual(['requesting', 1, 'no 1']);
    const stuck = run([{ type: 'begin' }, { type: 'fail' }, ...refused(HALT_TRIES)]);
    expect([stageOf(stuck), haltOf(stuck), stuck.context.halts, stuck.context.haltWhy]).toEqual([
      'failed',
      'stuck',
      HALT_TRIES,
      `no ${HALT_TRIES}`,
    ]);
    const unsettledStops = Array.from({ length: HALT_TRIES }, unsettled).flat();
    const ignored = run([{ type: 'begin' }, { type: 'stop' }, ...unsettledStops]);
    expect([stageOf(ignored), haltOf(ignored), ignored.context.halts, ignored.context.haltWhy]).toEqual([
      'stopping', // never stopped: T3 was not seen to settle its chats
      'stuck',
      HALT_TRIES,
      'running',
    ]);
    const mixed = run([{ type: 'begin' }, { type: 'stop' }, ...refused(1), ...unsettled(), ...refused(1)]);
    expect([haltOf(mixed), mixed.context.halts]).toEqual(['stuck', HALT_TRIES]);
    for (const over of [stuck, ignored]) {
      for (const e of [...refused(1), ...unsettled(), SETTLED]) expect(over.can(e)).toBe(false);
    }
    expect(() => move(stuck, SETTLED)).toThrow('a run in failed cannot take chats_settled');
    const halted = run([{ type: 'begin' }, { type: 'stop' }, SETTLED]);
    expect(halted.can({ type: 'interrupt_failed', why: 'x' })).toBe(false);
    expect(halted.can({ type: 'stop' })).toBe(false);
    expect(run([{ type: 'begin' }]).can(SETTLED)).toBe(false);
  });

  test('a stuck run can be queued again, its halt counted afresh', () => {
    const again = run([{ type: 'stop' }, ...refused(HALT_TRIES), { type: 'requeue' }]);
    expect([stageOf(again), again.context.halts, again.context.checks, again.context.haltWhy]).toEqual([
      'queued',
      0,
      0,
      '',
    ]);
    expect(again.context.attempt).toBe(2);
    const confirming = run([{ type: 'stop' }, { type: 'interrupt_sent', why: '' }, { type: 'requeue' }]);
    expect(stageOf(confirming)).toBe('queued');
  });

  test('a saved run comes back as it was; one saved before halts comes back halted, one saved halting requesting', () => {
    const saved = save(run([{ type: 'begin' }, { type: 'stop' }, ...refused(HALT_TRIES)]));
    expect(saved).toMatchObject({ stage: 'stopping', halt: 'stuck' });
    expect([stageOf(restore(saved)), haltOf(restore(saved))]).toEqual(['stopping', 'stuck']);
    const confirming = save(run([{ type: 'begin' }, { type: 'stop' }, { type: 'interrupt_sent', why: '' }]));
    expect(confirming).toMatchObject({ halt: 'confirming', context: { halts: 1, checks: 0 } });
    expect(haltOf(restore(confirming))).toBe('confirming');
    const stopped = save(run([{ type: 'begin' }, { type: 'stop' }, SETTLED]));
    expect(stopped).toMatchObject({ stage: 'stopped', halt: 'halted' });
    expect(stageOf(restore(stopped))).toBe('stopped');
    expect(save(run([{ type: 'begin' }])).halt).toBeUndefined();
    const { halts: _h, checks: _c, haltWhy: _w, ...before } = run([{ type: 'begin' }]).context;
    for (const stage of ['stopped', 'failed'] as const) {
      const old = restore({ stage, context: before });
      expect([stageOf(old), haltOf(old), old.context.halts]).toEqual([stage, 'halted', 0]);
      expect(stageOf(move(old, { type: 'requeue' }))).toBe('queued');
      const halting = restore({ stage, halt: 'halting', context: { ...before, halts: 1, haltWhy: 'no 1' } });
      const was = stage === 'stopped' ? 'stopping' : stage; // saved stopped before stopping, its chats still going
      expect([stageOf(halting), haltOf(halting), halting.context.halts, halting.context.checks]).toEqual([
        was,
        'requesting',
        1,
        0,
      ]);
      expect(haltOf(move(halting, { type: 'interrupt_sent', why: '' }))).toBe('confirming');
    }
    const oldStuck = restore({ stage: 'stopped', halt: 'stuck', context: before });
    expect([stageOf(oldStuck), haltOf(oldStuck)]).toEqual(['stopping', 'stuck']);
    expect(stageOf(restore({ stage: 'working', context: before }))).toBe('working');
  });
});

describe('a chat that goes quiet', () => {
  const to: Record<'planning' | 'working' | 'reviewing' | 'fixing', PipelineEvent[]> = {
    planning: [{ type: 'begin' }],
    working: [{ type: 'begin' }, { type: 'planned', risky: false }],
    reviewing: [
      { type: 'begin' },
      { type: 'planned', risky: false },
      { type: 'pr_opened' },
      { type: 'review_started' },
    ],
    fixing: [
      { type: 'begin' },
      { type: 'planned', risky: false },
      { type: 'pr_opened' },
      { type: 'review_started' },
      { type: 'reviewed', verdict: 'changes' },
    ],
  };

  test.each(CHAT_STAGES)('in %s leaves the run stuck there, asking its owner, until a nudge', (stage) => {
    const events = to[stage as keyof typeof to];
    expect(stuckOf(run(events))).toBe(false);
    const stuck = run([...events, { type: 'stalled', why: 'quiet' }]);
    expect([stageOf(stuck), stuckOf(stuck), askOf(stuck), haltOf(stuck)]).toEqual([stage, true, 'stalled', null]);
    expect(stuck.can({ type: 'stalled', why: 'quiet' })).toBe(false);
    const nudged = move(stuck, { type: 'nudged' });
    expect([stageOf(nudged), stuckOf(nudged), askOf(nudged)]).toEqual([stage, false, null]);
    expect(nudged.can({ type: 'nudged' })).toBe(false);
  });

  test('only a chat stage goes quiet; a stuck run stops, fails, or moves on on a fact its chat hands over', () => {
    for (const events of [[], [{ type: 'begin' }, { type: 'planned', risky: true }]] as PipelineEvent[][]) {
      expect(run(events).can({ type: 'stalled', why: 'quiet' })).toBe(false); // queued, plan_ok: nothing to watch
    }
    const stuck = run([...to.working, { type: 'stalled', why: 'quiet' }]);
    expect(stageOf(move(stuck, { type: 'stop' }))).toBe('stopping');
    expect(stageOf(move(stuck, { type: 'fail' }))).toBe('failed');
    const opened = move(stuck, { type: 'pr_opened' });
    expect([stageOf(opened), stuckOf(opened)]).toEqual(['pr_open', false]);
    const blocked = move(stuck, { type: 'question' });
    expect([stageOf(blocked), askOf(blocked)]).toEqual(['blocked', 'question']);
    const fixed = move(run([...to.fixing, { type: 'stalled', why: 'quiet' }]), { type: 'fixed' });
    expect([stageOf(fixed), stuckOf(fixed)]).toEqual(['reviewing', false]); // the next chat stage starts active
    expect(() => move(run(to.planning), { type: 'nudged' })).toThrow('cannot take nudged');
  });

  test('a stuck run is saved and comes back stuck; a halt stuck is not a quiet chat', () => {
    const saved = save(run([...to.reviewing, { type: 'stalled', why: 'quiet' }]));
    expect(saved).toMatchObject({ stage: 'reviewing', stuck: true });
    expect(saved.halt).toBeUndefined();
    const back = restore(saved);
    expect([stageOf(back), stuckOf(back), askOf(back)]).toEqual(['reviewing', true, 'stalled']);
    expect(save(run(to.reviewing)).stuck).toBeUndefined();
    expect(stuckOf(restore({ stage: 'working', context: run(to.working).context }))).toBe(false);
    const halted = run([{ type: 'begin' }, { type: 'stop' }, ...refused(HALT_TRIES)]);
    expect([haltOf(halted), stuckOf(halted), save(halted).stuck]).toEqual(['stuck', false, undefined]);
  });
});
