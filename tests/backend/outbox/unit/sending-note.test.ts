// What the sending rules tell the agent to say at the end of a turn: what it did or drafted, never internal files or whether
// the companion delivered it.
import { fresh } from '#tests/backend/support/companion/harness.ts';
import { beforeEach, expect, test } from 'bun:test';
import { briefs } from '#backend/src/features/briefs/index.ts';

beforeEach(async () => {
  await fresh();
});

test('the sending rules ask for a note of what was done, and never invite talk of receipts or delivery', () => {
  const rules = briefs.sending('/box', 'Sam', ['"thread": this thread']);
  expect(rules).toContain('say what you did or drafted');
  expect(rules).toContain('Never name a file, receipts or the outbox');
  expect(rules).toContain('never say whether');
  expect(rules).toContain('reports delivery itself');
  // the agent still reads the file to fix what was refused: the mechanism stays
  expect(rules).toContain('/box/receipts.json');
  expect(rules).toContain('fix what was refused');
  // the old invitation to check it and report that something went out is gone
  expect(rules).not.toContain('Check it before you say');
  expect(rules).not.toContain('something went out');
});
