// The keeper's schedule on a real queue: each connector's periodic check and its one timed renewal, set again without
// piling up, and both taken off together.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Queue } from 'bullmq';
import { connection, obliterateAll, queueOf } from '@agentlab/platform/queue';
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import { bullSigninJobs } from '#backend/src/features/connectors/index.ts';
import { AGENT } from '#backend/src/core/queue.ts';

const socket = process.env['AGENTLAB_TEST_QUEUE'];

describe.skipIf(!socket)('the sign-in keeper’s schedule', () => {
  let queue: Queue;

  beforeEach(async () => {
    queue = queueOf(AGENT, connection(socket));
    await obliterateAll(queue);
  });

  afterEach(async () => {
    await obliterateAll(queue);
    await queue.close();
  });

  test('one timed renewal per connector, moved when its time changes, and gone with the schedule', async () => {
    const jobs = bullSigninJobs(queue);
    const at = Date.now() + 10 * MINUTE_MS;
    await jobs.every('cranl', 20 * MINUTE_MS);
    await jobs.at('cranl', at);
    await jobs.at('cranl', at); // the same time again: nothing new
    expect((await queue.getDelayed()).map((j) => j.id)).toEqual(['connector-renewal-cranl']);
    await jobs.at('cranl', at + 30 * MINUTE_MS); // a renewed token: the renewal moves
    const delayed = await queue.getDelayed();
    expect(delayed.map((j): [string | undefined, unknown] => [j.id, j.data])).toEqual([
      ['connector-renewal-cranl', { server: 'cranl' }],
    ]);
    expect(Math.abs((delayed[0]?.timestamp ?? 0) + (delayed[0]?.delay ?? 0) - (at + 30 * MINUTE_MS))).toBeLessThan(
      1000,
    );
    expect(await jobs.scheduled()).toEqual(['cranl']);
    await jobs.unschedule('cranl');
    expect(await jobs.scheduled()).toEqual([]);
    expect(await queue.getDelayed()).toEqual([]);
  });
});
