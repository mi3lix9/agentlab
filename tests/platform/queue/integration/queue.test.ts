// The queue on a real Valkey (scripts/check.sh ts starts one and sets AGENTLAB_TEST_QUEUE); without one only the pure
// parts run.
import { afterAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { jobs } from '@agentlab/core/jobs';
import { useContracts } from '#packages/platform/src/rpc/fastify.ts';
import { client } from '@agentlab/core';
import { UnrecoverableError, type Job, type Queue, type Worker } from 'bullmq';
import Fastify from 'fastify';
import { z } from 'zod';
import { serveJobs } from '#packages/platform/src/queue/fastify.ts';
import {
  add,
  connection,
  defineJob,
  delayUntil,
  describeJob,
  handle,
  idle,
  queueOf,
  reasonText,
  recoverStalled,
  serverArgs,
  STALLED,
  stateOf,
  stopWorkers,
  titleOf,
  viewOf,
  workerOf,
  type Handler,
  type Resume,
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

function must(job: Job | null): Job {
  if (!job) throw new Error('not added');
  return job;
}

function fresh(): { name: string; queue: Queue } {
  const name = `test-${randomBytes(4).toString('hex')}`;
  const queue = queueOf(name, connection(socket));
  open.push(queue);
  return { name, queue };
}

describe('pure parts', () => {
  test("BullMQ's states as UIs name them", () => {
    expect(stateOf('delayed', 0)).toBe('delayed');
    expect(stateOf('delayed', 2)).toBe('retrying');
    expect(stateOf('prioritized', 0)).toBe('waiting');
    expect(stateOf('waiting-children', 0)).toBe('waiting');
    expect(stateOf('failed', 8)).toBe('failed');
  });

  test('a failure only restarts caused is said in plain words', () => {
    expect(reasonText(STALLED)).toBe('Stopped by a restart while it ran');
    expect(reasonText('T3 did not answer')).toBe('T3 did not answer');
    expect(reasonText('')).toBeNull();
  });

  test('outside a worker, idle waits and delayUntil returns', async () => {
    await idle(1);
    await delayUntil(Date.now() + 60_000, 'later');
  });

  test("a job's title and link come from its definition; data that does not fit says only its name", () => {
    const review = defineJob({
      queue: 'q',
      name: 'review',
      schema: z.object({ pr: z.string(), thread: z.string() }),
      title: (d) => `Review ${d.pr}`,
      link: (d) => (d.thread ? { label: 'T3 chat', thread: d.thread } : undefined),
    });
    const plain = defineJob({ queue: 'q', name: 'plain', schema: z.object({}), title: () => 'Plain' });
    expect(describeJob([review], { name: 'review', data: { pr: 'a/b#1', thread: 't1' } })).toEqual({
      title: 'Review a/b#1',
      link: { label: 'T3 chat', thread: 't1' },
    });
    expect(describeJob([review], { name: 'review', data: { pr: 'a/b#1', thread: '' } })).toEqual({
      title: 'Review a/b#1',
    });
    expect(describeJob([review, plain], { name: 'plain', data: {} })).toEqual({ title: 'Plain' });
    expect(describeJob([review], { name: 'review', data: { pr: 1 } })).toEqual({ title: 'review' });
  });

  test('no socket, no connection', () => {
    expect(() => connection('')).toThrow('AGENTLAB_QUEUE');
  });

  test('every stack runs its queue on a socket, append-only, never evicting', () => {
    const args = serverArgs('/q/valkey.sock', '/q/data').join(' ');
    expect(args).toContain('--port 0');
    expect(args).toContain('--appendonly yes');
    expect(args).toContain('--maxmemory-policy noeviction');
  });
});

describe.skipIf(!socket)('on a real queue', () => {
  test('a failing try is retried with backoff, then the job completes', async () => {
    const { name, queue } = fresh();
    const review = defineJob({
      queue: name,
      name: 'review',
      schema: z.object({ pr: z.string() }),
      title: (d) => `Review ${d.pr}`,
      options: { attempts: 3, backoff: { type: 'fixed', delay: 1500 } },
    });
    let tries = 0;
    open.push(
      workerOf(
        name,
        [
          handle(review, async (data) => {
            tries += 1;
            await Promise.resolve();
            if (tries === 1) throw new Error('T3 did not answer');
            return `reviewed ${data.pr}`;
          }),
        ],
        connection(socket),
      ),
    );
    const job = must(await add(queue, review, { pr: 'acme/app#7' }, { jobId: 'review-acme/app#7' }));
    const retrying = await until(
      async () => viewOf(queue, (await queue.getJob(job.id ?? '')) ?? job, 'x'),
      (v) => v.state === 'retrying',
    );
    expect(retrying).toMatchObject({
      state: 'retrying',
      actions: ['run-now', 'cancel'],
      attempt: 1,
      attempts: 3,
      failedReason: 'T3 did not answer',
    });
    expect(retrying.nextTryAt).toBeGreaterThan(Date.now() - 100);
    const done = await until(
      () => job.getState(),
      (s) => s === 'completed',
    );
    expect(done).toBe('completed');
    expect(titleOf([review], job)).toBe('Review acme/app#7');
  });

  test('out of tries: failed with its reason, kept, and a retry runs it again', async () => {
    const { name, queue } = fresh();
    const send = defineJob({
      queue: name,
      name: 'send',
      schema: z.object({ to: z.string() }),
      title: (d) => `Send to ${d.to}`,
      options: { attempts: 2, backoff: { type: 'fixed', delay: 50 } },
    });
    let fixed = false;
    open.push(
      workerOf(
        name,
        [
          handle(send, async () => {
            await Promise.resolve();
            if (!fixed) throw new Error('Slack refused: ratelimited');
          }),
        ],
        connection(socket),
      ),
    );
    const job = must(await add(queue, send, { to: 'owner' }));
    await until(
      () => job.getState(),
      (s) => s === 'failed',
    );
    const failed = await viewOf(queue, (await queue.getJob(job.id ?? '')) ?? job, 'Send');
    expect(failed).toMatchObject({ state: 'failed', attempt: 2, failedReason: 'Slack refused: ratelimited' });
    fixed = true;
    await (await queue.getJob(job.id ?? ''))?.retry('failed');
    expect(
      await until(
        () => job.getState(),
        (s) => s === 'completed',
      ),
    ).toBe('completed');
  });

  test('data that does not fit fails at once, without retries', async () => {
    const { name, queue } = fresh();
    const turn = defineJob({ queue: name, name: 'turn', schema: z.object({ task: z.string() }), title: () => 'Turn' });
    open.push(workerOf(name, [handle(turn, async () => Promise.resolve())], connection(socket)));
    const job = await queue.add('turn', { task: 7 });
    await until(
      () => job.getState(),
      (s) => s === 'failed',
    );
    const failed = await queue.getJob(job.id ?? '');
    expect(failed?.attemptsMade).toBe(1);
    expect(failed?.failedReason).toContain('bad data');
  });

  test('the jobs API: a failed job is listed with its title and reason, and retried from a UI', async () => {
    const { name, queue } = fresh();
    const post = defineJob({
      queue: name,
      name: 'post',
      schema: z.object({ channel: z.string() }),
      title: (d) => `Post in ${d.channel}`,
      options: { attempts: 1 },
    });
    let up = false;
    open.push(
      workerOf(
        name,
        [
          handle(post, async () => {
            await Promise.resolve();
            if (!up) throw new Error('channel not found');
          }),
        ],
        connection(socket),
      ),
    );
    const app = Fastify();
    useContracts(app);
    serveJobs(app, [queue], [post]);
    const base = await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const job = must(await add(queue, post, { channel: '#releases' }));
      await until(
        () => job.getState(),
        (s) => s === 'failed',
      );
      const api = client(jobs, { base });
      const { jobs: listed } = await api.list({ state: 'failed' });
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({ id: job.id, title: 'Post in #releases', failedReason: 'channel not found' });
      expect(await api.retry({ queue: name, id: 'nope' }).catch((e: unknown) => e)).toMatchObject({ status: 404 });
      up = true;
      await api.retry({ queue: name, id: job.id ?? '' });
      expect(
        await until(
          () => job.getState(),
          (s) => s === 'completed',
        ),
      ).toBe('completed');
      const again = await api.retry({ queue: name, id: job.id ?? '' }).catch((e: unknown) => e);
      expect(again).toMatchObject({ status: 409 });
    } finally {
      await app.close();
    }
  });

  test('a job whose worker died is picked up by another (stalled-job recovery)', async () => {
    const { name, queue } = fresh();
    const long = defineJob({ queue: name, name: 'long', schema: z.object({}), title: () => 'Long' });
    const fast = { lockDuration: 1000, stalledInterval: 500 };
    const dying = workerOf(name, [handle(long, () => new Promise<never>(() => undefined))], connection(socket), fast);
    const job = must(await add(queue, long, {}));
    await until(
      () => job.getState(),
      (s) => s === 'active',
    );
    await dying.close(true); // the process "died": its lock is never renewed
    let resumed = false;
    open.push(
      workerOf(
        name,
        [
          handle(long, async () => {
            resumed = true;
            await Promise.resolve();
          }),
        ],
        connection(socket),
        fast,
      ),
    );
    expect(
      await until(
        () => job.getState(),
        (s) => s === 'completed',
        20_000,
      ),
    ).toBe('completed');
    expect(resumed).toBe(true);
  }, 30_000);

  test('a stopping worker puts its running job back in line: no try, no stall, and the next run goes on', async () => {
    const { name, queue } = fresh();
    const long = defineJob({ queue: name, name: 'long', schema: z.object({ step: z.number() }), title: () => 'Long' });
    const runs: number[] = [];
    const first = workerOf(
      name,
      [
        handle(long, async (data, job) => {
          runs.push(data.step);
          await job.updateData({ step: data.step + 1 }); // its checkpoint
          for (;;) await idle(60_000);
        }),
      ],
      connection(socket),
    );
    const job = must(await add(queue, long, { step: 1 }));
    await until(
      () => job.getState(),
      (s) => s === 'active',
    );
    await until(
      () => Promise.resolve(runs.length),
      (n) => n === 1,
    );
    const began = Date.now();
    await stopWorkers([first]);
    expect(Date.now() - began).toBeLessThan(3000); // idle let go at once, not after the grace
    expect(await job.getState()).toBe('waiting');
    const client = await queue.backend.client;
    expect(await client.hget(queue.toKey(job.id ?? ''), 'stc')).toBeNull();
    const second = workerOf(
      name,
      [
        handle(long, async (data) => {
          runs.push(data.step);
          await Promise.resolve();
        }),
      ],
      connection(socket),
    );
    open.push(second);
    expect(
      await until(
        () => job.getState(),
        (s) => s === 'completed',
      ),
    ).toBe('completed');
    expect(runs).toEqual([1, 2]); // carried on from its checkpoint
    expect((await queue.getJob(job.id ?? ''))?.attemptsMade).toBe(1);
  }, 30_000);

  test('a job still busy when its worker stops is let go after the grace', async () => {
    const { name, queue } = fresh();
    const busy = defineJob({ queue: name, name: 'busy', schema: z.object({}), title: () => 'Busy' });
    const worker = workerOf(
      name,
      [handle(busy, () => new Promise<never>(() => undefined))],
      connection(socket),
      {},
      200,
    );
    const job = must(await add(queue, busy, {}));
    await until(
      () => job.getState(),
      (s) => s === 'active',
    );
    await stopWorkers([worker]);
    expect(await job.getState()).toBe('waiting');
  }, 30_000);

  test('a job waiting on something outside it is delayed, its slot free, and runs again with its data', async () => {
    const { name, queue } = fresh();
    const wait = defineJob({ queue: name, name: 'wait', schema: z.object({ asked: z.boolean() }), title: () => 'W' });
    let runs = 0;
    open.push(
      workerOf(
        name,
        [
          handle(wait, async (data, job) => {
            runs += 1;
            if (!data.asked) {
              await job.updateData({ asked: true });
              await delayUntil(Date.now() + 1500, 'the usage limit');
            }
            return 'answered';
          }),
        ],
        connection(socket),
        { concurrency: 1 },
      ),
    );
    const job = must(await add(queue, wait, { asked: false }));
    expect(
      await until(
        () => job.getState(),
        (s) => s === 'delayed',
      ),
    ).toBe('delayed');
    expect(await queue.getActiveCount()).toBe(0);
    const view = await viewOf(queue, (await queue.getJob(job.id ?? '')) as Job, 'W');
    expect(view.state).toBe('delayed'); // not a retry: no try was used
    expect(
      await until(
        () => job.getState(),
        (s) => s === 'completed',
      ),
    ).toBe('completed');
    expect(runs).toBe(2);
  }, 30_000);

  test('a job failed only as stalled is retried once on start, with a fresh stall count', async () => {
    const { name, queue } = fresh();
    const gone = defineJob({ queue: name, name: 'gone', schema: z.object({}), title: () => 'Gone' });
    const worker = workerOf(
      name,
      [
        handle(gone, () => {
          throw new Error(STALLED); // as BullMQ fails a job its restarts left stalled
        }),
      ],
      connection(socket),
    );
    const job = must(await add(queue, gone, {}, { attempts: 1 }));
    await until(
      () => job.getState(),
      (s) => s === 'failed',
    );
    await worker.pause();
    const client = await queue.backend.client;
    await client.hset(queue.toKey(job.id ?? ''), { stc: 3 });
    const view = await viewOf(queue, (await queue.getJob(job.id ?? '')) as Job, 'Gone');
    expect(view.failedReason).toBe('Stopped by a restart while it ran');
    expect(await recoverStalled(queue, () => 'lost')).toEqual([]); // its work can't go on
    expect(await recoverStalled(queue)).toEqual([job.id ?? '']);
    expect(await job.getState()).toBe('waiting');
    expect(await client.hget(queue.toKey(job.id ?? ''), 'stc')).toBeNull();
    await worker.resume(); // it stalls out again: no second automatic retry
    await until(
      () => job.getState(),
      (s) => s === 'failed',
    );
    await stopWorkers([worker]);
    expect(await recoverStalled(queue)).toEqual([]);
  }, 30_000);

  test('a job that stalls out again after a retry is retried again, as many times as it has attempts', async () => {
    const { name, queue } = fresh();
    const gone = defineJob({ queue: name, name: 'gone', schema: z.object({}), title: () => 'Gone' });
    const worker = workerOf(
      name,
      [
        handle(gone, () => {
          throw new UnrecoverableError(STALLED); // as BullMQ fails a job that stalled too often: no retry of its own
        }),
      ],
      connection(socket),
    );
    open.push(worker);
    const job = must(await add(queue, gone, {}, { attempts: 3 }));
    const failed = () =>
      until(
        () => job.getState(),
        (s) => s === 'failed',
      );
    for (let again = 1; again <= 3; again++) {
      await failed();
      expect(await recoverStalled(queue)).toEqual([job.id ?? '']); // a restart a long run lived through, again
    }
    await failed();
    expect(await recoverStalled(queue)).toEqual([]); // 3 attempts, 3 retries: a run that always fails stays failed
  }, 30_000);

  describe('a job BullMQ fails as stalled is put back in line by its worker, as its handler says', () => {
    // A handler that is failed as stalled for its first `stalls` runs (as BullMQ fails a job past its stall limit), then goes through.
    function stalling(resume: Resume | undefined, stalls: number) {
      const { name, queue } = fresh();
      const gone = defineJob({ queue: name, name: 'gone', schema: z.object({}), title: () => 'Gone' });
      let runs = 0;
      const run = async (): Promise<void> => {
        runs += 1;
        await Promise.resolve();
        if (runs <= stalls) throw new UnrecoverableError(STALLED);
      };
      const worker = workerOf(name, [resume ? handle(gone, run, () => resume) : handle(gone, run)], connection(socket));
      open.push(worker);
      return { queue, gone, runs: () => runs };
    }

    test('a stall that comes again and again never counts against a job whose work continues', async () => {
      const { queue, gone, runs } = stalling('continues', 6); // more stalls than the job has attempts
      const job = must(await add(queue, gone, {}, { attempts: 2 }));
      expect(
        await until(
          () => job.getState(),
          (s) => s === 'completed',
        ),
      ).toBe('completed');
      expect(runs()).toBe(7);
    }, 30_000);

    test('a job that starts over is retried as many times as it has attempts, then stays failed', async () => {
      const { queue, gone, runs } = stalling('again', 99);
      const job = must(await add(queue, gone, {}, { attempts: 3 }));
      await until(
        () => Promise.resolve(runs()),
        (n) => n >= 4,
      );
      await Bun.sleep(500);
      expect(runs()).toBe(4); // its first run and its 3 retries
      expect(await job.getState()).toBe('failed');
    }, 30_000);

    test('a job whose work is gone stays failed, and one that says nothing is retried by the start only', async () => {
      for (const resume of ['lost', undefined] as const) {
        const { queue, gone, runs } = stalling(resume, 99);
        const job = must(await add(queue, gone, {}, { attempts: 3 }));
        await until(
          () => job.getState(),
          (s) => s === 'failed',
        );
        await Bun.sleep(500);
        expect(runs()).toBe(1);
        expect(await job.getState()).toBe('failed');
      }
    }, 30_000);

    test('a worker killed over and over while it holds the job never fails it: past BullMQ’s stall limit the next one carries on', async () => {
      const { name, queue } = fresh();
      const long = defineJob({ queue: name, name: 'long', schema: z.object({}), title: () => 'Long' });
      const fast = { lockDuration: 1000, stalledInterval: 500, maxStalledCount: 1 };
      let started = 0;
      let stalls = 0;
      const hang = (): Handler =>
        handle(
          long,
          () => {
            started += 1;
            return new Promise<never>(() => undefined);
          },
          () => 'continues',
        );
      const job = must(await add(queue, long, {}, { attempts: 1 }));
      for (let deaths = 1; deaths <= 3; deaths++) {
        const dying = workerOf(name, [hang()], connection(socket), fast);
        dying.on('failed', (_job, error) => {
          if (error.message === STALLED) stalls += 1;
        });
        await until(
          () => Promise.resolve(started),
          (n) => n >= deaths,
          30_000,
        );
        await dying.close(true); // the process "died": its lock is never renewed
      }
      let finished = false;
      open.push(
        workerOf(
          name,
          [
            handle(long, async () => {
              finished = true;
              await Promise.resolve();
            }),
          ],
          connection(socket),
          fast,
        ),
      );
      expect(
        await until(
          () => job.getState(),
          (s) => s === 'completed',
          30_000,
        ),
      ).toBe('completed');
      expect(finished).toBe(true);
      expect(stalls).toBeGreaterThan(0); // BullMQ did fail it as stalled: the worker put it back
    }, 90_000);
  });
});
