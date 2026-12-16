// The agent-worker's schedules on a real Valkey (scripts/check.sh ts starts one and sets AGENTLAB_TEST_QUEUE).
import { describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { connection } from '@agentlab/platform/queue';
import { Effect, type Context } from 'effect';
import { CleanupAgentJobs } from '#backend/src/features/cleanup/index.ts';
import { janitorLook, toolsUpdate } from '#backend/src/features/cleanup/utils/agent-jobs.ts';

const socket = process.env['AGENTLAB_TEST_QUEUE'];
const start = (...args: Parameters<Context.Service.Shape<typeof CleanupAgentJobs>['start']>) =>
  Effect.runPromise(Effect.flatMap(CleanupAgentJobs.make, (jobs) => jobs.start(...args)));

test('the jobs repeat on their own: one failure never retries into the next run', () => {
  for (const def of [toolsUpdate, janitorLook]) {
    expect(def.options.attempts).toBe(1);
    expect(def.title({})).toBeTruthy();
  }
});

describe.skipIf(!socket)('on a real queue', () => {
  test('both schedules run their work, the update first only after its delay, and a failure leaves the list once a later run goes fine', async () => {
    const queueName = `tools-test-${randomBytes(4).toString('hex')}`;
    const ran: string[] = [];
    let failOnce = true;
    const { queue, worker } = await start(
      connection(socket),
      {
        check: () => {
          ran.push('check');
          return Promise.resolve('current');
        },
        look: () => {
          ran.push('look');
          if (failOnce) {
            failOnce = false;
            return Promise.reject(new Error('no /proc'));
          }
          return Promise.resolve({ stopped: [] });
        },
      },
      { checkEveryMs: 400, firstCheckMs: 600, janitorEveryMs: 200 },
      queueName,
    );
    try {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && !(ran.includes('check') && ran.filter((r) => r === 'look').length >= 3)) {
        await Bun.sleep(50);
      }
      expect(ran.filter((r) => r === 'look').length).toBeGreaterThanOrEqual(3);
      expect(ran.indexOf('check')).toBeGreaterThan(ran.indexOf('look')); // T3 gets its head start
      while (Date.now() < deadline && (await queue.getFailed()).length) await Bun.sleep(50);
      expect(await queue.getFailed()).toEqual([]);
      expect((await queue.getJobSchedulers()).map((s) => s.key).toSorted()).toEqual(['janitor', 'tools-update']);
    } finally {
      await worker.close();
      await queue.obliterate({ force: true });
      await queue.close();
    }
  }, 20_000);
});
