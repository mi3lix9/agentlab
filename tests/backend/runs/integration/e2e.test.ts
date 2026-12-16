// A whole run against T3 as it really is to the core, and T3 down for a minute and a half before each step of it:
// however it restarts, the run ends merged with two chats, every message sent once, every report once and in order,
// and nothing left owed or waiting. (A restart in the middle of a call: e2e-cut.test.ts.)
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { closeAll, expectClean, STEPS, WAITS, whole } from '#tests/support/accounts/e2e.ts';
import { loudLog, quietLog } from '#tests/support/accounts/world.ts';

beforeAll(quietLog);
afterAll(loudLog);
afterEach(closeAll);

// The steps before which a chat's turn runs, so T3 going down cuts it.
const CUT_TURNS = new Set(['plan', 'PR', 'changes', 'fixed', 'approve']);

describe('a whole run against T3', () => {
  test('with no restart: every stage in turn, through the real chats', async () => {
    const { w, sim, stages } = await whole();
    expect(stages).toEqual(WAITS);
    expectClean(w, sim);
  });

  // the world's clock stands still while a call is out, so however long T3 takes to answer, nothing times out early
  test('with T3 slow to answer: the same run, every message once', async () => {
    const { w, sim, stages } = await whole(undefined, 40);
    expect(stages).toEqual(WAITS);
    expectClean(w, sim);
  });

  for (const [at, step] of STEPS.entries()) {
    test(`T3 down before "${step.name}"`, async () => {
      const { w, sim } = await whole({ at, how: 'between' });
      expectClean(w, sim);
      const carryOn = sim.said().filter((m) => m.text.startsWith('Your last turn was cut off because T3 restarted'));
      expect(carryOn).toHaveLength(CUT_TURNS.has(step.name) ? 1 : 0); // the turn the restart cut, told once
    });
  }
});
