// A companion's own test on the shared harness: fresh() connects the chat transport, and an errand brief names who asked.
// The template ships this file, so the CI check on it proves the harness and what it imports run in a checkout.
import { fresh } from '#tests/backend/support/companion/harness.ts';
import { beforeEach, expect, test } from 'bun:test';
import { errand } from '#backend/src/features/briefs/utils/kinds.ts';

beforeEach(fresh);

test('an errand brief names who asked and what', () => {
  const brief = errand('Alex', 'wrote to you', 'Sam', 'please send me the invoice', ['Alex: hi'], [], 'req-C1-5');
  expect(brief).toContain('Alex wrote to you in');
  expect(brief).toContain('please send me the invoice');
});
