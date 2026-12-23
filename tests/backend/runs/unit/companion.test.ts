// A run's review by the owner's companion (a hand-over in runs.db the bridge serves), or by the agent's own review
// chat on the review ladder; and the merge, always the owner's.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { decide, startRun, stopRun } from '#backend/src/features/runs/utils/owner-events.ts';
import { CLAUDE, tiersOf } from '#tests/support/t3-models.ts';
import { companion, handed, toReview } from '#tests/support/accounts/flows.ts';
import { dispatch, loudLog, quietLog, World } from '#tests/support/accounts/world.ts';

const worlds: World[] = [];
beforeAll(quietLog);
afterAll(loudLog);
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});

async function world(bot = true, reviews: World['reviews'] = 'orchestrator'): Promise<World> {
  const w = await World.open();
  w.bot = bot;
  w.reviews = reviews;
  worlds.push(w);
  return w;
}

// A world whose run looks every 30 s: the pickup and answer windows run minutes, and every look of a 2 s poll costs real
// time (hundreds of them took seconds, and past the test's timeout on a busy host). The windows end on a look.
async function windowed(): Promise<World> {
  const w = await world();
  w.deps.pollMs = 30 * SECOND_MS;
  return w;
}

describe('with a companion', () => {
  test('the review is handed to it, and its verdict drives the fix loop', async () => {
    const w = await world();
    await toReview(w);
    expect(handed(w)).toMatchObject([
      { id: 'run1-a1-r0-review', kind: 'review', repo: 'acme/app', number: 12, state: 'open' },
    ]);
    expect(w.facts()?.reviewBy).toBe('companion');
    expect(w.t3.chats).toHaveLength(1); // no review chat of its own
    const review = 'https://github.com/acme/app/pull/12#pullrequestreview-7';
    companion(w, 'run1-a1-r0-review', { type: 'answer' }, { verdict: 'changes', summary: 'one bug', url: review });
    await w.look();
    expect(w.stage()).toBe('fixing');
    const fix = w.t3.sent('t1').at(-1) ?? '';
    expect(fix).toContain('one bug');
    expect(fix).toContain(review); // its findings are in its review on GitHub, which the work chat is pointed at
    w.hand('t1', 'card.json', { pr: 'acme/app#12', fixed: true });
    await w.look();
    expect(
      handed(w)
        .filter((h) => h.state === 'open')
        .map((h) => h.id),
    ).toEqual(['run1-a1-r1-review']); // a new round
    companion(w, 'run1-a1-r1-review', { type: 'answer' }, { verdict: 'approve', summary: 'good' });
    await w.look();
    expect(w.stage()).toBe('merge_ok');
  });

  test("one that can't review leaves it to the agent's own review chat", async () => {
    const w = await world();
    await toReview(w);
    companion(w, 'run1-a1-r0-review', { type: 'refuse' }, { problem: 'the GitHub App is not set up yet' });
    await w.look();
    expect(w.t3.chats[1]?.title.startsWith('Review ')).toBe(true);
    expect(w.facts()?.reviewBy).toBe('agent');
    expect(w.link.got.some((r) => r.detail.includes('GitHub App is not set up'))).toBe(true);
    w.hand('t2', 'review.json', { verdict: 'approve' });
    await w.look();
    expect(w.stage()).toBe('merge_ok');
  });

  test('one that never picks it up (down or stuck) leaves it to the agent after the pickup window', async () => {
    const w = await windowed();
    await toReview(w);
    await w.later(w.deps.pickupMs);
    expect(w.t3.chats[1]?.title.startsWith('Review ')).toBe(true);
    expect(w.facts()?.reviewBy).toBe('agent');
    expect(handed(w)).toMatchObject([
      { state: 'refused', problem: 'the companion did not pick it up within 5 minutes' },
    ]);
    expect(w.link.got.some((r) => r.detail.includes('did not pick it up'))).toBe(true);
    w.hand('t2', 'review.json', { verdict: 'approve' });
    await w.look();
    expect(w.stage()).toBe('merge_ok');
  });

  test('one it picked up is waited for past the pickup window, up to the answer cap', async () => {
    const w = await windowed();
    await toReview(w);
    companion(w, 'run1-a1-r0-review', { type: 'take' });
    await w.later(w.deps.pickupMs * 2);
    expect(w.t3.chats).toHaveLength(1); // no review chat of its own
    expect(handed(w)).toMatchObject([{ state: 'taken' }]);
    companion(w, 'run1-a1-r0-review', { type: 'answer' }, { verdict: 'approve', summary: 'good' });
    await w.look();
    expect(w.stage()).toBe('merge_ok');
  });

  test('one it picked up but never answers is left to the agent after the answer cap', async () => {
    const w = await windowed();
    await toReview(w);
    companion(w, 'run1-a1-r0-review', { type: 'take' });
    await w.later(w.deps.companionWaitMs);
    expect(handed(w)).toMatchObject([{ state: 'refused', problem: 'no answer from the companion' }]);
    expect(w.t3.chats).toHaveLength(2);
    w.hand('t2', 'review.json', { verdict: 'approve' });
    await w.look();
    expect(w.stage()).toBe('merge_ok');
  });

  test('a review the owner stopped is withdrawn: the run is held asking Nudge or Stop, and a Nudge hands it over again', async () => {
    const w = await world();
    await toReview(w);
    companion(w, 'run1-a1-r0-review', { type: 'withdraw' }, { problem: 'the owner stopped the review' });
    await w.look();
    expect(w.t3.chats).toHaveLength(1); // no review chat of its own
    expect(w.stage()).toBe('reviewing');
    expect(w.link.lastAsk()?.kind).toBe('stalled');
    expect(w.link.lastAsk()?.text).toContain('You stopped the review');
    await w.later('10 minutes'); // held: nothing hands it over again by itself
    expect(handed(w)).toMatchObject([{ state: 'withdrawn' }]);
    await w.do('decide', decide({ runId: 'run1', ask: 'stalled', yes: true, by: 'owner' }));
    await w.look();
    expect(handed(w)).toMatchObject([{ id: 'run1-a1-r0-review', state: 'open' }]);
    companion(w, 'run1-a1-r0-review', { type: 'answer' }, { verdict: 'approve', summary: 'good' });
    await w.look();
    expect(w.stage()).toBe('merge_ok');
  });

  test('bug 6: stopping the run withdraws the companion review it handed over', async () => {
    const w = await world();
    await toReview(w);
    companion(w, 'run1-a1-r0-review', { type: 'take' });
    await w.do('stop', stopRun('run1', 'owner'));
    await w.look();
    expect(handed(w)).toMatchObject([{ state: 'withdrawn', problem: 'the run no longer wants it' }]);
    expect(w.stage()).toBe('stopped');
  });

  test('a PR whose head is unchanged since the companion reviewed it keeps that verdict: it is not handed over again', async () => {
    const w = await world();
    await toReview(w);
    const url = 'https://github.com/acme/app/pull/12#pullrequestreview-7';
    companion(
      w,
      'run1-a1-r0-review',
      { type: 'answer' },
      { verdict: 'approve', summary: 'good', url, head: 'c0ffee1' },
    );
    await w.look();
    expect(w.stage()).toBe('merge_ok');
    await w.do('stop', stopRun('run1', 'owner'));
    await w.later('1 minute');
    // Resume goes back to review: the PR is as it was, so the review it had holds
    await w.do('start', startRun(dispatch({ runId: 'run2', resume: true })));
    await w.look();
    await w.look();
    expect(handed(w).find((h) => h.runId === 'run2')).toMatchObject({
      state: 'done',
      verdict: 'approve',
      head: 'c0ffee1',
    });
    expect(w.stage('run2')).toBe('merge_ok');
    expect(w.link.got.some((r) => r.detail.includes('Unchanged since its review at c0ffee1'))).toBe(true);
    expect(w.t3.chats).toHaveLength(1); // nor a review chat of its own

    // a push since: reviewed again
    const again = await world();
    await toReview(again);
    companion(
      again,
      'run1-a1-r0-review',
      { type: 'answer' },
      { verdict: 'changes', summary: 'a bug', head: 'c0ffee1' },
    );
    await again.look();
    again.github.pr.headRefOid = 'beef002';
    again.hand('t1', 'card.json', { pr: 'acme/app#12', fixed: true });
    await again.look();
    expect(handed(again).find((h) => h.id === 'run1-a1-r1-review')?.state).toBe('open');
  });

  test("the merge is the owner's, through the agent's own sign-in, never the companion's GitHub App", async () => {
    const w = await world();
    await toReview(w);
    companion(w, 'run1-a1-r0-review', { type: 'answer' }, { verdict: 'approve' });
    await w.look();
    expect(w.link.lastAsk()?.kind).toBe('merge');
    await w.do('decide', decide({ runId: 'run1', ask: 'merge', yes: true, by: 'owner' }));
    await w.look();
    expect(w.stage()).toBe('merged');
    expect(w.github.merges).toEqual([
      ['pr', 'merge', '12', '-R', 'acme/app', '--squash', '--match-head-commit', 'c0ffee1'],
    ]);
    expect(handed(w).map((h) => h.kind)).toEqual(['review']);
  });

  test('a push after the review is never merged: the yes holds for the reviewed commit only', async () => {
    const w = await world();
    await toReview(w);
    companion(w, 'run1-a1-r0-review', { type: 'answer' }, { verdict: 'approve', head: 'c0ffee1' });
    await w.look();
    w.github.pr.headRefOid = 'beef002';
    await w.do('decide', decide({ runId: 'run1', ask: 'merge', yes: true, by: 'owner' }));
    await w.look();
    expect(w.stage()).toBe('merge_ok');
    expect(w.facts()?.note).toContain('commits pushed after its review (c0ffee1)');
    expect(w.github.merges).toHaveLength(0);
  });

  test('the owner’s yes merges only a green PR: a running CI is waited for, a failing one goes back to them', async () => {
    const w = await world();
    await toReview(w);
    companion(w, 'run1-a1-r0-review', { type: 'answer' }, { verdict: 'approve' });
    await w.look();
    w.github.pr.statusCheckRollup = [{ conclusion: '', status: 'IN_PROGRESS' }];
    await w.do('decide', decide({ runId: 'run1', ask: 'merge', yes: true, by: 'owner' }));
    await w.look();
    expect(w.stage()).toBe('merging');
    expect(w.facts()?.mergeLooks).toBe(1);
    w.github.pr.statusCheckRollup = [{ conclusion: 'FAILURE' }];
    await w.later('1 minute');
    expect(w.stage()).toBe('merge_ok');
    expect(w.facts()?.note).toContain('Not merged: CI is failing');
    expect(w.github.calls.filter((c) => c[1] === 'merge')).toHaveLength(0);
  });
});

describe("the agent's own review chat on the ladder", () => {
  const SURE = '{"complexity":"small","risk":false,"guard":false,"runnable":true,"removes":false,"sure":true}';

  const ESCALATION = { to: 'deep' as const, by: 'lane b', reason: 'a lock order it cannot trace' };

  async function review(w: World, escalations: unknown[] = []) {
    w.t3.tiers = tiersOf(CLAUDE);
    await toReview(w);
    const chat = w.t3.chats[1];
    if (!chat) throw new Error('no review chat');
    w.hand('t2', 'review.json', { verdict: 'approve', summary: 'good', advised: 2, escalations });
    await w.look();
    return chat;
  }

  test('the quick tier sizes it, the standard tier leads on its effort, and the run says who sized, led and advised', async () => {
    const w = await world(false, 'ladder');
    w.rungs = { quick: SURE };
    const chat = await review(w);
    expect(w.asks).toEqual(['quick']);
    expect(chat.model).toEqual({ model: 'standard', effort: 'lowest' });
    expect(chat.message).toContain('This chat runs on the standard tier (claude-sonnet-5-5)');
    expect(chat.message).toContain('the advisor');
    expect(chat.message).toContain('review.json');
    expect(w.facts()?.reviewPlan).toMatchObject({ sized: 'quick', advised: 2 });
    const details = w.link.got.map((r) => r.detail);
    expect(details.some((x) => x.startsWith('Quick sized it · Standard lead'))).toBe(true);
    expect(details.some((x) => x.includes('Quick sized it · Standard lead · Deep advised 2×'))).toBe(true);
  });

  // The top model's id is named in one place only: the instruction for a deep child's request for advice.
  const topMentions = (message: string) => message.split('claude-fable-5-2').length - 1;

  test('a PR with no signal has no deep lane, and the top model is named only as advice a deep child can ask for', async () => {
    const w = await world(false, 'ladder');
    w.rungs = { quick: SURE };
    const chat = await review(w);
    expect(chat.message).not.toContain('- lane b: target.model "claude-opus-5-5"');
    expect(chat.message).not.toContain('(deep:');
    expect(w.facts()?.reviewPlan?.deepWhy).toBeUndefined();
    expect(topMentions(chat.message)).toBe(1);
    expect(chat.message).toContain('Only a deep child can ask for the top model');
  });

  test('a guarded PR stays on the standard tier: the lanes, the verify and the lead, no deep lane', async () => {
    const w = await world(false, 'ladder');
    w.rungs = { quick: SURE };
    w.github.prFiles = [
      { filename: 'src/auth/session.ts', status: 'modified', additions: 5, deletions: 2, patch: '@@' },
    ];
    const chat = await review(w);
    expect(typeof chat.model === 'object' && chat.model.model).toBe('standard');
    expect(w.facts()?.reviewPlan).toMatchObject({ guard: true });
    expect(w.facts()?.reviewPlan?.deepWhy).toBeUndefined();
    expect(chat.message).not.toContain('(deep:');
    expect(chat.message).toContain('- lane a: target.model "claude-sonnet-5-5"');
    expect(chat.message).toContain('- lane b: target.model "claude-sonnet-5-5"');
    expect(chat.message).toContain('- the verify children: target.model "claude-sonnet-5-5"');
    expect(topMentions(chat.message)).toBe(1);
  });

  test('a climb the lead reports is recorded on the plan and shown in the run', async () => {
    const w = await world(false, 'ladder');
    w.rungs = { quick: SURE };
    const top = { to: 'top' as const, by: 'deep lane b', reason: 'a race across three services' };
    await review(w, [ESCALATION, top]);
    expect(w.facts()?.reviewPlan?.escalations).toEqual([ESCALATION, top]);
    const details = w.link.got.map((r) => r.detail);
    expect(details.some((x) => x.includes('lane b asked Deep: a lock order it cannot trace'))).toBe(true);
    expect(details.some((x) => x.includes('deep lane b asked the top model: a race across three services'))).toBe(true);
  });

  test('when every rung fails, the standard tier leads with every lane and no deep lane', async () => {
    const w = await world(false, 'ladder');
    const chat = await review(w);
    expect(w.asks).toEqual(['quick', 'standard']);
    expect(chat.model).toEqual({ model: 'standard', effort: 'default' });
    expect(chat.message).toContain('no model could size it');
    expect(chat.message).not.toContain('- lane b: target.model "claude-opus-5-5"');
    expect(topMentions(chat.message)).toBe(1);
    expect(w.facts()?.reviewPlan).toMatchObject({ sized: 'none' });
    expect(w.facts()?.reviewPlan?.deepWhy).toBeUndefined();
  });

  test('by default the review is orchestrated: the deep tier leads, its lanes are on the standard tier, f included', async () => {
    const w = await world(false);
    w.rungs = { quick: SURE };
    const chat = await review(w);
    expect(w.asks).toEqual(['quick']);
    expect(chat.model).toEqual({ model: 'deep', effort: 'default' });
    expect(chat.message).toContain('as the orchestrator of this review');
    expect(chat.message).toContain('- lane f: target.model "claude-sonnet-5-5"');
    expect(chat.message).toContain('\nf. Code quality and organisation');
    expect(chat.message).not.toContain('- the advisor');
    expect(chat.message).toContain('"advised": <the number of questions you put to the top model, 0 or 1>');
    expect(topMentions(chat.message)).toBe(1);
    expect(w.facts()?.reviewPlan).toMatchObject({ mode: 'orchestrator', sized: 'quick', advised: 2 });
    const details = w.link.got.map((r) => r.detail);
    expect(details.some((x) => x.startsWith('Quick sized it · Deep lead (orchestrator)'))).toBe(true);
  });

  test('an orchestrated review no rung could size still has every lane under the deep lead', async () => {
    const w = await world(false);
    const chat = await review(w);
    expect(w.asks).toEqual(['quick', 'standard']);
    expect(chat.model).toEqual({ model: 'deep', effort: 'default' });
    expect(chat.message).toContain('no model could size it');
    expect(w.facts()?.reviewPlan).toMatchObject({ mode: 'orchestrator', sized: 'none' });
    expect(w.facts()?.reviewPlan?.lanes.map((l) => l.id)).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  });

  test('an agent whose T3 reports no models gets the plain brief on its default model', async () => {
    const w = await world(false);
    await toReview(w);
    expect(w.asks).toEqual([]);
    expect(w.t3.chats[1]?.model).toBe(false);
    expect(w.t3.chats[1]?.message).toContain('Approve only what you would merge');
    w.hand('t2', 'review.json', { verdict: 'approve' });
    await w.look();
    expect(w.facts()?.reviewPlan).toBeNull();
  });
});
