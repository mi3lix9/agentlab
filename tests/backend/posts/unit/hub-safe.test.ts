// The hub loads the posts feature to read companion.db's polls: loading it opens no companion.db and makes no folder.
import { expect, test } from 'bun:test';
import { loadsNothing } from '#tests/backend/support/hub-safe.ts';

test('loading the posts opens nothing of a companion', async () => {
  expect(
    await loadsNothing('posts', 'Object.keys(f.pollsTable).includes("id") + " " + typeof f.PostsService'),
  ).toContain('true function');
});
