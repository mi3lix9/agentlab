// What a run's chat hands over, read once its turn finished: a plan (one PR, or split into parts), the work against
// the plan's steps (the completion guard), a fix round, a review verdict, or a question for the owner.
import { describe, expect, test } from 'bun:test';
import { coveredBy, partsOf, readPlan, readReview, readWork } from '#backend/src/features/runs/utils/handoff.ts';

const PLAN = ['Read the redirect', 'Fix it', 'Test it'];
const DONE = [1, 2, 3].map((step) => ({ step, done: true }));

describe('a plan', () => {
  test('is read with its risk, reasons and touches; a question wins over it; anything else is missing', () => {
    expect(readPlan({ plan: PLAN, risk: 'low', reasons: ['small'], touches: ['app/login.py'] })).toMatchObject({
      outcome: 'complete',
      plan: { plan: PLAN, risk: 'low', reasons: ['small'], touches: ['app/login.py'] },
      parts: [],
    });
    expect(readPlan({ plan: PLAN, question: 'Which login?' })).toEqual({ outcome: 'question', text: 'Which login?' });
    expect(readPlan({})).toEqual({ outcome: 'missing' });
    expect(readPlan({ plan: [] })).toEqual({ outcome: 'missing' });
    expect(readPlan({ plan: PLAN, risk: 'odd' })).toMatchObject({ plan: { risk: 'normal' } }); // an unknown risk is normal
  });

  test('splits into parts only when they cover every step exactly once', () => {
    const two = [
      { title: 'Schema', steps: [1] },
      { title: 'API', steps: [2, 3] },
    ];
    expect(partsOf(PLAN, two)).toEqual(two);
    expect(partsOf(PLAN, [{ title: 'All', steps: [1, 2, 3] }])).toEqual([]); // one part is one PR
    expect(partsOf(PLAN, [two[0], { title: 'API', steps: [2] }] as typeof two)).toEqual([]); // step 3 left out
    expect(partsOf(PLAN, [two[0], { title: 'API', steps: [1, 2, 3] }] as typeof two)).toEqual([]); // step 1 twice
    expect(partsOf(PLAN, [two[0], { title: 'API', steps: [2, 4] }] as typeof two)).toEqual([]); // no step 4
    expect(readPlan({ plan: PLAN, parts: two })).toMatchObject({ outcome: 'complete', parts: two });
    expect(coveredBy(PLAN, two)).toEqual([1]);
    expect(coveredBy(PLAN, [])).toEqual([1, 2, 3]);
  });
});

describe('the work (the completion guard)', () => {
  const pr = { pr: 'acme/app#12', pr_url: 'https://github.com/acme/app/pull/12' };

  test('is taken when every step is done or moved to a new issue with why', () => {
    const steps = [
      { step: 1, done: true },
      { step: 2, done: true },
      { step: 3, moved: 'AGE-9', why: 'needs a design' },
    ];
    expect(readWork({ ...pr, steps }, PLAN, [1, 2, 3], 'work')).toEqual({
      outcome: 'complete',
      pr: { repo: 'acme/app', number: 12, url: pr.pr_url },
      moved: [{ step: 3, issue: 'AGE-9', why: 'needs a design' }],
    });
  });

  test('a step neither done nor moved (or moved without why) is partial, naming each one left', () => {
    const steps = [
      { step: 1, done: true },
      { step: 3, moved: 'AGE-9', why: '' },
    ];
    expect(readWork({ ...pr, steps }, PLAN, [1, 2, 3], 'work')).toEqual({
      outcome: 'partial',
      missing: ['2. Fix it', '3. Test it'],
    });
  });

  test('a hand-over with no pull request is partial too (its steps unread), and an empty one is missing', () => {
    expect(readWork({ steps: DONE }, PLAN, [1, 2, 3], 'work')).toEqual({
      outcome: 'partial',
      missing: [
        'the pull request ("pr": "owner/repo#number", "pr_url")',
        '1. Read the redirect',
        '2. Fix it',
        '3. Test it',
      ],
    });
    expect(readWork({}, PLAN, [1, 2, 3], 'work')).toEqual({ outcome: 'missing' });
    expect(readWork({ question: 'Which branch?' }, PLAN, [1, 2, 3], 'work')).toEqual({
      outcome: 'question',
      text: 'Which branch?',
    });
  });

  test('a split run covers only its part’s steps', () => {
    expect(readWork({ ...pr, steps: [{ step: 1, done: true }] }, PLAN, [1], 'work')).toMatchObject({
      outcome: 'complete',
    });
  });

  test('a fix round needs "fixed", not the steps', () => {
    expect(readWork({ pr: pr.pr, fixed: true }, PLAN, [1, 2, 3], 'fix')).toMatchObject({ outcome: 'complete' });
    expect(readWork({ pr: pr.pr }, PLAN, [1, 2, 3], 'fix')).toEqual({
      outcome: 'partial',
      missing: ['"fixed": true once the findings are fixed'],
    });
  });
});

describe('a review', () => {
  test('is a verdict with its findings; anything else is missing', () => {
    expect(
      readReview({ verdict: 'changes', summary: 'one bug', findings: [{ title: 'Off by one', line: 3 }, 'junk'] }),
    ).toEqual({
      outcome: 'complete',
      verdict: 'changes',
      summary: 'one bug',
      findings: [{ title: 'Off by one', path: '', line: '3', body: '' }],
      advised: 0,
      escalations: [],
    });
    expect(readReview({ verdict: 'maybe' })).toEqual({ outcome: 'missing' });
  });

  test('keeps the climbs that name who asked and why, and drops the rest', () => {
    const got = readReview({
      verdict: 'approve',
      escalations: [
        { to: 'deep', by: ' lane b ', reason: 'too subtle' },
        { to: 'top', by: 'deep lane b', reason: 'a race' },
        { to: 'quick', by: 'x', reason: 'y' },
        'junk',
      ],
    });
    expect(got.outcome === 'complete' && got.escalations).toEqual([
      { to: 'deep', by: 'lane b', reason: 'too subtle' },
      { to: 'top', by: 'deep lane b', reason: 'a race' },
    ]);
  });
});
