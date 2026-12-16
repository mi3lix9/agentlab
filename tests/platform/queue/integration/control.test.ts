// The controls on jobs, queues and schedules, on a real Valkey (AGENTLAB_TEST_QUEUE, as scripts/check.sh sets it).
import { afterAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { jobs } from '@agentlab/core/jobs';
import { useContracts } from '#packages/platform/src/rpc/fastify.ts';
import { client } from '@agentlab/core';
import type { Job, Queue, Worker } from 'bullmq';
import Fastify from 'fastify';
import { z } from 'zod';
import { serveJobs } from '#packages/platform/src/queue/fastify.ts';
import {
  add,
  auditOf,
  cancelJob,
  connection,
  defineJob,
  handle,
  idle,
  jobsApi,
  listJobs,
  markOf,
  obliterateAll,
  onStopRunning,
  pauseJob,
  pauseQueue,
  pauseSchedule,
  queueOf,
  Refused,
  resumeJob,
  resumeSchedule,
  retryJob,
  runJobNow,
  runSchedule,
  schedulePaused,
  schedulesOf,
  viewOf,
  waitOutUsageLimit,
  workerOf,
} from '#packages/platform/src/queue/index.ts';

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
    await Bun.sleep(50);
  }
}

function fresh() {
  const name = `ctl-${randomBytes(4).toString('hex')}`;
  const queue = queueOf(name, connection(socket));
  open.push(queue);
  const work = defineJob({
    queue: name,
    name: 'work',
    schema: z.object({ n: z.number() }),
    title: (d) => `Work ${d.n}`,
  });
  return { name, queue, work };
}

function must(job: Job | null): Job {
  if (!job) throw new Error('not added');
  return job;
}

const view = (queue: Queue) => (job: Job) => viewOf(queue, job, job.name);
const stateIn = async (queue: Queue, id: string) =>
  (await listJobs(queue, (j) => j.name)).find((v) => v.id === id)?.state;

describe.skipIf(!socket)('job controls on a real queue', () => {
  test('a waiting or delayed job cancelled goes, is shown cancelled with who did it, and is never added again', async () => {
    const { queue, work } = fresh();
    const waiting = must(await add(queue, work, { n: 1 }, { jobId: 'w-1' }));
    const delayed = must(await add(queue, work, { n: 2 }, { jobId: 'd-1', delay: 60_000 }));
    await cancelJob(queue, waiting.id ?? '', 'owner@x.io', view(queue));
    await cancelJob(queue, delayed.id ?? '', 'owner@x.io', view(queue));
    expect(await queue.getJob('w-1')).toBeUndefined();
    expect(await queue.getJob('d-1')).toBeUndefined();
    const listed = await listJobs(queue, (j) => j.name);
    expect(listed.map((v) => [v.id, v.state, v.failedReason])).toEqual([
      ['w-1', 'cancelled', 'Cancelled by owner@x.io'],
      ['d-1', 'cancelled', 'Cancelled by owner@x.io'],
    ]);
    expect(await add(queue, work, { n: 1 }, { jobId: 'w-1' })).toBeNull(); // a scan adding it again does nothing
    expect((await auditOf(queue, 'w-1')).map((e) => [e.by, e.what])).toEqual([['owner@x.io', 'Cancelled']]);
    expect((await listJobs(queue, (j) => j.name, 'failed')).length).toBe(0); // not a failure anyone must look at
  });

  test('a running job cancelled: its handler is told, stops its chat, and the job ends cancelled', async () => {
    const { name, queue, work } = fresh();
    const interrupted: string[] = [];
    let aborted = false;
    open.push(
      workerOf(
        name,
        [
          handle(work, async (_d, _job, cancelled) => {
            await new Promise<void>((resolve) => {
              cancelled.addEventListener('abort', () => {
                aborted = true;
                // as a review stops its T3 chat, which takes a moment
                setTimeout(() => {
                  interrupted.push('thread-7');
                  resolve();
                }, 300);
              });
            });
          }),
        ],
        connection(socket),
      ),
    );
    const job = must(await add(queue, work, { n: 3 }, { jobId: 'a-1' }));
    await until(
      () => job.getState(),
      (s) => s === 'active',
    );
    await cancelJob(queue, 'a-1', 'owner@x.io', view(queue));
    expect(await stateIn(queue, 'a-1')).toBe('cancelling'); // its worker has not stopped it yet
    expect(
      await until(
        () => stateIn(queue, 'a-1'),
        (s) => s === 'cancelled',
      ),
    ).toBe('cancelled');
    expect(aborted).toBe(true);
    expect(interrupted).toEqual(['thread-7']);
    expect(
      await until(
        async () => (await auditOf(queue, 'a-1')).map((e) => e.what),
        (w) => w.length === 2,
      ),
    ).toEqual(['Cancel asked', 'Cancelled']);
    await until(
      async () => (await queue.getJob('a-1')) === undefined,
      (gone) => gone,
    );
    expect(await add(queue, work, { n: 3 }, { jobId: 'a-1' })).toBeNull();
    expect(retryJob(queue, 'a-1', 'owner@x.io')).rejects.toBeInstanceOf(Refused);
  }, 30_000);

  test("a cancel made in another process reaches the running job through the worker's look", async () => {
    const { name, queue, work } = fresh();
    let aborted = false;
    open.push(
      workerOf(
        name,
        [
          handle(work, async (_d, _job, cancelled) => {
            cancelled.addEventListener('abort', () => (aborted = true));
            for (;;) await idle(100);
          }),
        ],
        connection(socket),
      ),
    );
    const job = must(await add(queue, work, { n: 4 }));
    await until(
      () => job.getState(),
      (s) => s === 'active',
    );
    const before = onStopRunning(() => undefined); // as if the worker ran elsewhere
    try {
      await cancelJob(queue, job.id ?? '', 'owner@x.io', view(queue));
      expect(
        await until(
          () => Promise.resolve(aborted),
          (a) => a,
        ),
      ).toBe(true);
      expect(
        await until(
          () => stateIn(queue, job.id ?? ''),
          (s) => s === 'cancelled',
        ),
      ).toBe('cancelled');
    } finally {
      onStopRunning(before);
    }
  }, 30_000);

  test('a paused job is held in line, resumed to its time, and run now', async () => {
    const { name, queue, work } = fresh();
    const ran: number[] = [];
    const worker = workerOf(
      name,
      [
        handle(work, async (d) => {
          ran.push(d.n);
          await Promise.resolve();
        }),
      ],
      connection(socket),
    );
    open.push(worker);
    await worker.pause();
    const waiting = must(await add(queue, work, { n: 5 }));
    const delayed = must(await add(queue, work, { n: 6 }, { delay: 60_000 }));
    await pauseJob(queue, waiting.id ?? '', 'owner@x.io');
    await pauseJob(queue, delayed.id ?? '', 'owner@x.io');
    expect(await stateIn(queue, waiting.id ?? '')).toBe('paused');
    expect(await stateIn(queue, delayed.id ?? '')).toBe('paused');
    void worker.resume(); // the worker takes the paused waiting job and parks it
    expect(
      await until(
        () => waiting.getState(),
        (s) => s === 'delayed',
      ),
    ).toBe('delayed');
    expect(ran).toEqual([]);
    expect(await stateIn(queue, waiting.id ?? '')).toBe('paused');
    await resumeJob(queue, delayed.id ?? '', 'owner@x.io'); // back to its minute
    expect(await stateIn(queue, delayed.id ?? '')).toBe('delayed');
    expect(resumeJob(queue, delayed.id ?? '', 'owner@x.io')).rejects.toThrow('It is not paused.');
    await resumeJob(queue, waiting.id ?? '', 'owner@x.io');
    await until(
      () => waiting.getState(),
      (s) => s === 'completed',
    );
    await runJobNow(queue, delayed.id ?? '', 'owner@x.io');
    await until(
      () => delayed.getState(),
      (s) => s === 'completed',
    );
    expect(ran.toSorted((a, b) => a - b)).toEqual([5, 6]);
    expect((await auditOf(queue, delayed.id ?? '')).map((e) => e.what)).toEqual(['Paused', 'Resumed', 'Run now']);
  }, 30_000);

  test('a running job cannot be paused, only cancelled', async () => {
    const { name, queue, work } = fresh();
    open.push(workerOf(name, [handle(work, async () => idle(10_000))], connection(socket)));
    const job = must(await add(queue, work, { n: 7 }));
    await until(
      () => job.getState(),
      (s) => s === 'active',
    );
    expect(pauseJob(queue, job.id ?? '', 'owner@x.io')).rejects.toThrow('cancel it instead');
    await cancelJob(queue, job.id ?? '', 'owner@x.io', view(queue));
  }, 30_000);

  test('a queue paused and resumed, recorded on the queue', async () => {
    const { queue } = fresh();
    await pauseQueue(queue, true, 'admin@x.io');
    expect(await queue.isPaused()).toBe(true);
    await pauseQueue(queue, false, 'admin@x.io');
    expect(await queue.isPaused()).toBe(false);
    expect((await auditOf(queue, null)).map((e) => [e.by, e.what])).toEqual([
      ['admin@x.io', 'Paused the queue'],
      ['admin@x.io', 'Resumed the queue'],
    ]);
  });

  test('a queue obliterated with its controls: a new job that takes an old id is neither cancelled nor paused', async () => {
    const { queue, work } = fresh();
    const cancelled = must(await add(queue, work, { n: 20 }, { delay: 60_000 }));
    const paused = must(await add(queue, work, { n: 21 }, { delay: 60_000 }));
    await cancelJob(queue, cancelled.id ?? '', 'owner@x.io', view(queue));
    await pauseJob(queue, paused.id ?? '', 'owner@x.io');
    await obliterateAll(queue);
    const again = [must(await add(queue, work, { n: 22 })), must(await add(queue, work, { n: 23 }))];
    expect(again.map((j) => j.id)).toEqual([cancelled.id, paused.id]); // ids start over
    for (const job of again) expect(await markOf(queue, job.id ?? '')).toBe('run');
    expect(await auditOf(queue, cancelled.id ?? '')).toEqual([]);
  });

  test('a schedule paused stays out until resumed, and runs now once while paused', async () => {
    const { queue, work } = fresh();
    await queue.upsertJobScheduler('nightly', { pattern: '0 3 * * *', tz: 'UTC' }, { name: work.name, data: { n: 8 } });
    const [listed] = await schedulesOf(queue);
    expect(listed).toMatchObject({ name: 'nightly', job: 'work', pattern: '0 3 * * *', paused: false });
    expect(listed?.next).toBeGreaterThan(Date.now());
    await pauseSchedule(queue, 'nightly', 'admin@x.io');
    expect(await schedulePaused(queue, 'nightly')).toBe(true);
    expect(await queue.getJobScheduler('nightly')).toBeUndefined();
    expect(await schedulesOf(queue)).toEqual([
      {
        queue: queue.name,
        name: 'nightly',
        job: 'work',
        last: null,
        pattern: '0 3 * * *',
        every: null,
        tz: 'UTC',
        next: null,
        paused: true,
      },
    ]);
    const ran = await runSchedule(queue, 'nightly', 'admin@x.io');
    expect(ran.data).toEqual({ n: 8 });
    await resumeSchedule(queue, 'nightly', 'admin@x.io');
    expect(await schedulePaused(queue, 'nightly')).toBe(false);
    expect((await queue.getJobScheduler('nightly'))?.pattern).toBe('0 3 * * *');
    expect((await auditOf(queue, null)).map((e) => e.what)).toEqual([
      'Paused the nightly schedule',
      'Ran the nightly schedule now',
      'Resumed the nightly schedule',
    ]);
  });

  test("a schedule's runs are listed only while they run or once they failed; its last run shows on the schedule", async () => {
    const { name, queue, work } = fresh();
    const api = jobsApi([queue], [work]);
    await queue.upsertJobScheduler('daily', { pattern: '0 3 * * *', tz: 'UTC' }, { name: work.name, data: { n: 1 } });
    // its next run is the schedule's, not a delayed job, nor counted as one
    expect((await api.list({})).jobs).toEqual([]);
    let [shown] = (await api.queues({})).queues;
    expect(shown?.counts['delayed']).toBe(0);
    expect((await api.queues({})).schedules).toMatchObject([{ name: 'daily', title: 'Work 1', last: null }]);

    const go = { fail: false };
    open.push(
      workerOf(
        name,
        [
          handle(work, async () => {
            await Bun.sleep(1);
            if (go.fail) throw new Error('GitHub said no');
          }),
        ],
        connection(socket),
      ),
    );
    await queue.upsertJobScheduler('often', { every: 300 }, { name: work.name, data: { n: 2 }, opts: { attempts: 1 } });
    const lastOf = async () => (await api.queues({})).schedules.find((s) => s.name === 'often')?.last;
    expect(await until(lastOf, (l) => l?.ok === true)).toMatchObject({ ok: true, reason: null });
    // a run that went fine is its last run, not a job done
    expect((await api.list({})).jobs.filter((j) => j.state === 'completed')).toEqual([]);
    go.fail = true;
    expect(await until(lastOf, (l) => l?.ok === false)).toMatchObject({ ok: false, reason: 'GitHub said no' });
    const failed = await until(
      async () => (await api.list({ state: 'failed' })).jobs,
      (j) => j.length > 0,
    );
    expect(failed[0]).toMatchObject({ title: 'Work 2', schedule: 'often', state: 'failed' });
    [shown] = (await api.queues({})).queues;
    expect(shown?.counts['completed']).toBeUndefined();
    // the next run that goes fine takes its failed runs off the list
    go.fail = false;
    expect(
      await until(
        async () => (await api.list({ state: 'failed' })).jobs,
        (j) => j.length === 0,
      ),
    ).toEqual([]);
    await queue.removeJobScheduler('often');
  });

  test('a job out of usage waits delayed until the reset, saying why, recorded once however often it comes round', async () => {
    const { name, queue, work } = fresh();
    let runs = 0;
    open.push(
      workerOf(
        name,
        [
          handle(work, async () => {
            runs += 1;
            if (runs < 3) await waitOutUsageLimit(Date.now() + 300);
            if (runs === 3) await waitOutUsageLimit(Date.now() + 60_000);
          }),
        ],
        connection(socket),
      ),
    );
    const job = must(await add(queue, work, { n: 9 }));
    await until(
      () => Promise.resolve(runs),
      (n) => n === 3,
    );
    const v = await until(
      async () => viewOf(queue, must((await queue.getJob(job.id ?? '')) ?? null), 'W'),
      (x) => x.state === 'delayed',
    );
    expect(v).toMatchObject({ state: 'delayed', why: 'the usage limit', attempt: 0 });
    expect(v.nextTryAt).toBeGreaterThan(Date.now() + 50_000);
    expect((await auditOf(queue, job.id ?? '')).map((e) => [e.by, e.what, e.why])).toEqual([
      ['agentlab', 'Waiting', 'the usage limit'],
    ]);
  }, 30_000);

  test('the jobs API: one job with its record, bulk actions with each result, queues and schedules', async () => {
    const { queue, work } = fresh();
    const app = Fastify();
    useContracts(app);
    serveJobs(app, [queue], [work]);
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const api = client(jobs, { base: `http://127.0.0.1:${port}` });
    try {
      const a = must(await add(queue, work, { n: 10 }, { delay: 60_000 }));
      const b = must(await add(queue, work, { n: 11 }, { delay: 60_000 }));
      await api.act({ queue: queue.name, id: a.id ?? '', action: 'pause', by: 'owner@x.io' });
      const one = await api.get({ queue: queue.name, id: a.id ?? '' });
      expect(one.job).toMatchObject({ state: 'paused', title: 'Work 10', why: 'paused by owner@x.io' });
      expect(one.job.audit?.map((e) => e.what)).toEqual(['Paused']);
      const bulk = await api.bulk({
        jobs: [
          { queue: queue.name, id: a.id ?? '' },
          { queue: queue.name, id: b.id ?? '' },
          { queue: queue.name, id: 'nope' },
        ],
        action: 'cancel',
        by: 'owner@x.io',
      });
      expect(bulk.results.map((r) => r.ok)).toEqual([true, true, false]);
      expect(bulk.results[2]?.error).toBe('That job is gone.');
      expect((await api.list({ state: 'cancelled' })).jobs.length).toBe(2);
      expect(api.act({ queue: queue.name, id: a.id ?? '', action: 'retry', by: 'x' })).rejects.toThrow();
      await api.queue({ queue: queue.name, action: 'pause', by: 'admin@x.io' });
      const { queues, schedules } = await api.queues({});
      expect(queues[0]).toMatchObject({ name: queue.name, paused: true });
      expect(queues[0]?.audit.map((e) => e.what)).toEqual(['Paused the queue']);
      expect(schedules).toEqual([]);
    } finally {
      await app.close();
    }
  });
});
