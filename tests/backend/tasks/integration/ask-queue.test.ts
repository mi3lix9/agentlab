// The hub's asks on a real Valkey (AGENTLAB_TEST_QUEUE): a refusal the hub hears at once leaves no failed job, and one that
// ends after the hub stopped waiting stays failed with its reason, where the owner's Needs you lists it.
import { fresh, t3Quiet } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { connection } from '@agentlab/platform/queue';
import type { Worker } from 'bullmq';
import { asks } from '#backend/src/features/companions/index.ts';
import { jobs } from '#backend/src/features/tasks/index.ts';

const SOCKET = process.env['AGENTLAB_TEST_QUEUE'];
const GONE = 'That case is not there any more.';

let workers: Worker[] = [];
let run = 0;

async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

// The failed jobs of the asks queue, as the hub's list of the companion's failed jobs reads them.
async function failed(): Promise<{ id: string | undefined; reason: string }[]> {
  const found = await jobs.queue('asks').getJobs(['failed']);
  return found.map((j) => ({ id: j.id, reason: j.failedReason }));
}

describe.skipIf(!SOCKET)('the hub asks on a real queue', () => {
  beforeEach(async () => {
    await fresh();
    t3Quiet();
    jobs.useQueues(connection(SOCKET), `-asks-${process.pid}-${++run}`);
  });
  afterEach(async () => {
    for (const w of workers) await w.close();
    workers = [];
    for (const q of jobs.queues()) await q.obliterate({ force: true });
    await jobs.closeQueues();
    mock.restore();
  });

  test('a refusal the hub hears within the wait leaves no failed job for Needs you', async () => {
    workers = jobs.startWorkers();
    const outcome = await asks.take('q1', { type: 'remirror', task: 'nope' });
    expect(outcome).toEqual({ ok: false, reason: GONE });
    expect(await failed()).toEqual([]);
  });

  test('an ask that ends after the hub stopped waiting is answered as taken, and its refusal stays failed with the reason', async () => {
    // no worker yet: the ask is queued, not ended, when the wait is over
    expect(await asks.take('q2', { type: 'remirror', task: 'nope' }, 0)).toEqual({ ok: true });
    expect(await failed()).toEqual([]);
    workers = jobs.startWorkers();
    await until('the refusal', async () => (await failed()).length === 1);
    expect(await failed()).toEqual([{ id: asks.jobId('q2'), reason: GONE }]);
  });
});
