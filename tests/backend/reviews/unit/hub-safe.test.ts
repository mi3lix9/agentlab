// The hub loads the reviews feature to read companion.db's pull requests: loading it opens no companion.db and makes no
// folder.
import { expect, test } from 'bun:test';
import { loadsNothing } from '#tests/backend/support/hub-safe.ts';

test('loading the reviews opens nothing of a companion', async () => {
  expect(
    await loadsNothing('reviews', 'Object.keys(f.pulls).includes("review") + " " + typeof f.ReviewsPullsService'),
  ).toContain('true function');
});
