// The owner is asked to merge only a PR that is clean: the review approved it with no open finding, and CI is green (or
// the repo has none). Findings left open and failing CI go to a fix round, running CI is waited for.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { decide, startRun } from '#backend/src/features/runs/utils/owner-events.ts';
import { companion, handed, toReview } from '#tests/support/accounts/flows.ts';
import { dispatch, loudLog, PLAN, PR, quietLog, World } from '#tests/support/accounts/world.ts';

const worlds: World[] = [];
beforeAll(quietLog);
afterAll(loudLog);
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});

const REVIEW = 'https://github.com/acme/app/pull/12#pullrequestreview-7';
const FAILED = [
  { conclusion: 'FAILURE', name: 'test', detailsUrl: 'https://github.com/acme/app/actions/runs/9/job/1' },
  { conclusion: 'SUCCESS', name: 'lint' },
];
const GREEN = [{ conclusion: 'SUCCESS', name: 'test' }];
const RUNNING = [{ conclusion: '', status: 'IN_PROGRESS', name: 'test' }];

async function world(): Promise<World> {
  const w = await World.open();
  w.bot = true;
  worlds.push(w);
  return w;
}

// The companion's answer to round `r` of the PR handed over.
function answer(w: World, r: number, verdict: 'approve' | 'changes', findings: number, summary = 'reviewed'): void {
  const head = w.github.pr.headRefOid; // reviewed as it stands on GitHub
  companion(w, `run1-a1-r${r}-review`, { type: 'answer' }, { verdict, summary, url: REVIEW, head, findings });
}

function asks(w: World, kind: string): string[] {
  return w.link.got.flatMap((r) => (r.ask?.kind === kind ? [r.ask.text] : []));
}

describe('an approval is not yet a merge ask', () => {
  test('the live case: approved with 1 finding and CI failing is a fix round, never a merge ask', async () => {
    const w = await world();
    w.github.pr.statusCheckRollup = FAILED;
    await toReview(w);
    answer(w, 0, 'approve', 1, '1 finding · QA verified');
    await w.look();
    expect(w.stage()).toBe('fixing');
    expect(asks(w, 'merge')).toEqual([]);
    const fix = w.t3.sent('t1').at(-1) ?? '';
    expect(fix).toContain('approved it but left 1 finding open');
    expect(fix).toContain(REVIEW);
    expect(fix).toContain('reply on its review comment');
    expect(fix).toContain('CI is failing on:\n- test (https://github.com/acme/app/actions/runs/9/job/1)');
    expect(fix).toContain('gh run view <run id> --log-failed');
  });

  test('approved with 1 finding and green CI is a fix round too, then the review again, then the merge ask', async () => {
    const w = await world();
    await toReview(w);
    answer(w, 0, 'approve', 1);
    await w.look();
    expect(w.stage()).toBe('fixing');
    expect(w.t3.sent('t1').at(-1)).not.toContain('CI is failing');
    w.github.pr.headRefOid = 'beef002'; // the fix is pushed: a new commit to review
    w.hand('t1', 'card.json', { pr: 'acme/app#12', fixed: true });
    await w.look();
    expect(handed(w).filter((h) => h.state === 'open')).toMatchObject([{ id: 'run1-a1-r1-review' }]);
    answer(w, 1, 'approve', 0);
    await w.look();
    expect(w.stage()).toBe('merge_ok');
    expect(asks(w, 'merge')).toHaveLength(1);
    expect(asks(w, 'merge')[0]).toContain('with no open findings, CI is green');
  });

  test("the agent's own review chat: its non-blocking findings go to the fix chat as well", async () => {
    const w = await world();
    w.bot = false;
    await toReview(w);
    w.hand('t2', 'review.json', {
      verdict: 'approve',
      summary: 'one nit',
      findings: [{ title: 'Rename the helper', path: 'app/login.py', line: 4, body: 'It reads wrong.' }],
    });
    await w.look();
    expect(w.stage()).toBe('fixing');
    expect(w.t3.sent('t1').at(-1)).toContain('Rename the helper (app/login.py:4): It reads wrong.');
    expect(asks(w, 'merge')).toEqual([]);
  });

  test('approved clean with CI running waits, and asks to merge once CI is green', async () => {
    const w = await world();
    w.github.pr.statusCheckRollup = RUNNING;
    await toReview(w);
    answer(w, 0, 'approve', 0);
    await w.look();
    expect(w.stage()).toBe('reviewing');
    expect(w.facts()?.holding).toBe('ci');
    await w.later('5 minutes');
    expect(w.stage()).toBe('reviewing');
    expect(asks(w, 'merge')).toEqual([]);
    w.github.pr.statusCheckRollup = GREEN;
    await w.later('1 minute');
    expect(w.stage()).toBe('merge_ok');
    expect(asks(w, 'merge')).toHaveLength(1);
    expect(asks(w, 'merge')[0]).toContain('CI is green');
    expect(w.facts()?.holding).toBe('');
    expect(w.facts()?.review.head).toBe('c0ffee1');
  });

  test('approved clean with CI running that then fails gets a CI fix round', async () => {
    const w = await world();
    w.github.pr.statusCheckRollup = RUNNING;
    await toReview(w);
    answer(w, 0, 'approve', 0);
    await w.look();
    w.github.pr.statusCheckRollup = FAILED;
    await w.later('1 minute');
    expect(w.stage()).toBe('fixing');
    expect(w.t3.sent('t1').at(-1)).toContain('The pull request is approved (round 1 of 3), but CI is failing on:');
    expect(asks(w, 'merge')).toEqual([]);
  });

  test('approved clean with no CI asks to merge at once', async () => {
    const w = await world();
    w.github.pr.statusCheckRollup = [];
    await toReview(w);
    answer(w, 0, 'approve', 0);
    await w.look();
    expect(w.stage()).toBe('merge_ok');
    expect(asks(w, 'merge')[0]).toContain('there is no CI');
  });

  test('approved clean with CI failing gets a CI fix round, and the fix is reviewed again whatever it changed', async () => {
    const w = await world();
    w.github.pr.statusCheckRollup = FAILED;
    await toReview(w);
    answer(w, 0, 'approve', 0);
    await w.look();
    expect(w.stage()).toBe('fixing');
    const fix = w.t3.sent('t1').at(-1) ?? '';
    expect(fix).toContain('The pull request is approved (round 1 of 3), but CI is failing on:');
    w.github.pr.statusCheckRollup = GREEN;
    w.github.pr.headRefOid = 'beef002';
    w.hand('t1', 'card.json', { pr: 'acme/app#12', fixed: true });
    await w.look();
    expect(w.stage()).toBe('reviewing');
    expect(handed(w).filter((h) => h.state === 'open')).toMatchObject([{ id: 'run1-a1-r1-review' }]);
    expect(asks(w, 'merge')).toEqual([]);
    answer(w, 1, 'approve', 0);
    await w.look();
    expect(w.stage()).toBe('merge_ok');
    expect(w.facts()?.review.head).toBe('beef002'); // the one the new review was published at
    await w.do('decide', decide({ runId: 'run1', ask: 'merge', yes: true, by: 'owner' }));
    await w.look();
    expect(w.stage()).toBe('merged');
    expect(w.github.merges[0]?.at(-1)).toBe('beef002');
  });

  test('a fix that leaves CI failing, once reviewed, gets another CI round within the rounds', async () => {
    const w = await world();
    w.github.pr.statusCheckRollup = FAILED;
    await toReview(w);
    answer(w, 0, 'approve', 0);
    await w.look();
    w.github.pr.headRefOid = 'beef002';
    w.hand('t1', 'card.json', { pr: 'acme/app#12', fixed: true });
    await w.look();
    answer(w, 1, 'approve', 0);
    await w.look();
    expect(w.stage()).toBe('fixing');
    expect(w.loaded()?.snapshot.context.rounds).toBe(2);
    expect(asks(w, 'merge')).toEqual([]);
  });

  test('the rounds running out ask the owner, saying what is left', async () => {
    const w = await world();
    w.github.pr.statusCheckRollup = FAILED;
    await toReview(w, dispatch({}, { rounds: 1 }));
    answer(w, 0, 'approve', 1);
    await w.look();
    expect(w.stage()).toBe('fixing');
    w.github.pr.headRefOid = 'beef002';
    w.hand('t1', 'card.json', { pr: 'acme/app#12', fixed: true });
    await w.look();
    answer(w, 1, 'approve', 1);
    await w.look();
    expect(w.stage()).toBe('blocked');
    expect(w.link.lastAsk()).toEqual({
      kind: 'question',
      text: 'Still 1 open finding and CI failing after 1 fix rounds: take a look, then answer to go on.',
    });
    expect(asks(w, 'merge')).toEqual([]);
  });

  test('a CI that never finishes is the owner’s to look at, not an endless wait', async () => {
    const w = await world();
    w.github.pr.statusCheckRollup = RUNNING;
    await toReview(w);
    answer(w, 0, 'approve', 0);
    await w.later('2 hours');
    expect(w.stage()).toBe('blocked');
    expect(w.link.lastAsk()?.text).toContain('CI has not finished in 60 minutes');
    expect(asks(w, 'merge')).toEqual([]);
  });

  test('the low-risk auto merge waits for the approval to be clean, and merges once it is', async () => {
    const w = await world();
    w.github.pr.statusCheckRollup = GREEN;
    await w.do('start', startRun(dispatch({}, { merge: 'low_risk', plans: 'never' })));
    await w.look();
    w.hand('t1', 'card.json', { ...PLAN, risk: 'low' });
    await w.look();
    w.hand('t1', 'card.json', PR);
    await w.look();
    answer(w, 0, 'approve', 1);
    await w.later('1 minute');
    expect(w.stage()).toBe('fixing'); // a finding is open: not merged
    w.github.pr.headRefOid = 'beef002';
    w.hand('t1', 'card.json', { pr: 'acme/app#12', fixed: true });
    await w.look();
    answer(w, 1, 'approve', 0);
    await w.later('1 minute');
    expect(w.stage()).toBe('merged');
  });
});
