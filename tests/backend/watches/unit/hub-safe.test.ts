// The agent's Accounts and its `watch` command load the watches feature: loading it opens no companion.db and makes no
// folder, and reaches no T3 value (only the Accounts entry does).
import { expect, test } from 'bun:test';
import { loadsNothing } from '#tests/backend/support/hub-safe.ts';

test('loading the watches opens nothing of a companion', async () => {
  expect(
    await loadsNothing('watches', 'typeof f.WatchesService + " " + typeof f.WatchesCli + " " + typeof f.watchChat'),
  ).toContain('function function object');
});
