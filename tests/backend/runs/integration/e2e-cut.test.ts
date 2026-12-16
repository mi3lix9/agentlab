// A whole run against T3 as it really is to the core, and T3 restarting in the middle of its next call from each step
// on: the chat start or message lands, the call fails. The run never starts another chat or sends a message twice.
// (After the review's OK nothing more goes to T3: the merge is GitHub's.)
import { afterAll, afterEach, beforeAll, describe, test } from 'bun:test';
import { closeAll, expectClean, STEPS, whole } from '#tests/support/accounts/e2e.ts';
import { loudLog, quietLog } from '#tests/support/accounts/world.ts';

beforeAll(quietLog);
afterAll(loudLog);
afterEach(closeAll);

describe('a whole run against T3 restarting in the middle of a call', () => {
  for (const [at, step] of STEPS.slice(0, -2).entries()) {
    test(`the first call to T3 from "${step.name}" on`, async () => {
      const { w, sim } = await whole({ at, how: 'during' });
      expectClean(w, sim);
    });
  }
});
