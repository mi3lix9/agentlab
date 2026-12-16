// A host chore's process dies with its watcher when a deploy restarts it: the job goes back in line and runs again,
// with no try used and no "failed" for the page, on a real Valkey (AGENTLAB_TEST_QUEUE).
import { afterAll, expect, test } from 'bun:test';
import { add, connection, queueOf, stopWorkers, workerOf } from '@agentlab/platform/queue';
import type { Queue, Worker } from 'bullmq';
import { depsJob } from '#backend/src/features/jobs/utils/defs.ts';
import { fakeHost, handlers } from '#tests/backend/support/host/helpers.ts';

const socket = process.env['AGENTLAB_TEST_QUEUE'];
const open: (Queue | Worker)[] = [];

afterAll(async () => {
  for (const q of open.toReversed()) await q.close();
});

async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (ok(value) || Date.now() > end) return value;
    await Bun.sleep(25);
  }
}

test('the dependency job whose process died with a restarting watcher is run again, no try used', async () => {
  const fake = fakeHost();
  const queue = queueOf(depsJob.queue, connection(socket));
  open.push(queue);
  await queue.obliterate({ force: true });
  const started: string[] = [];
  let ended = (): void => undefined;
  const killed = new Promise<void>((resolve) => {
    ended = resolve;
  });
  fake.answer = async (_cmd, o) => {
    started.push('run');
    if (started.length > 1) return { code: 0, out: `result: ${JSON.stringify({ report: {} })}` };
    o.onLine?.('step: Running tests/backend/deps (3 of 40)');
    await killed; // the watcher's stop signals this process as well
    return { code: 1, out: 'step: Running tests/backend/deps (3 of 40)' };
  };
  const make = (): Worker => {
    const mine = handlers(fake.host, {}).filter((h) => h.def.queue === depsJob.queue);
    const worker = workerOf(depsJob.queue, mine, connection(socket));
    open.push(worker);
    return worker;
  };
  const first = make();
  const job = await add(queue, depsJob, {});
  if (!job) throw new Error('not added');
  await until(
    () => Promise.resolve(started.length),
    (n) => n === 1,
  );
  const stopping = stopWorkers([first]);
  ended();
  await stopping;
  expect(await job.getState()).toBe('waiting');
  make();
  expect(
    await until(
      () => job.getState(),
      (s) => s === 'completed',
    ),
  ).toBe('completed');
  expect(started).toEqual(['run', 'run']);
  expect((await queue.getJob(job.id ?? ''))?.attemptsMade).toBe(1);
}, 30_000);
