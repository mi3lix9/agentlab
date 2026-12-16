// Others load the cases feature (the outbox, the posts, the tasks): loading it opens no companion.db and makes no folder.
import { expect, test } from 'bun:test';
import { loadsNothing } from '#tests/backend/support/hub-safe.ts';

test('loading the cases opens nothing of a companion', async () => {
  expect(await loadsNothing('cases', 'Object.keys(f).sort().join()')).toContain(
    'CasesService,cases,errands,inbox,loadSlackMirror,mirror,requests,summary',
  );
});
