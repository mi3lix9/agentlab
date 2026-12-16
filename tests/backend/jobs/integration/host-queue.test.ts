// The host queue on a real Valkey (scripts/check.sh ts sets AGENTLAB_TEST_QUEUE): ids that make adding twice a no-op,
// schedules that follow the cluster, a manage job from the hub's call to agentctl's answer, and its state on the API.
import { afterAll, describe, expect, test } from 'bun:test';
import { appendFileSync, writeFileSync } from 'node:fs';
import { connection, queueOf, workerOf } from '@agentlab/platform/queue';
import type { Queue, Worker } from 'bullmq';
import { Effect } from 'effect';
import { hostApp, watchRuntime } from '#backend/src/entry/host.ts';
import { CHORES, HOST, NETWORK, REQUESTS } from '#backend/src/features/jobs/utils/defs.ts';
import { enqueueOf, newId, type Queues } from '#backend/src/features/jobs/utils/enqueue.ts';
import { listSchedules, runNow, syncSchedules } from '#backend/src/features/jobs/utils/schedules.ts';
import { fakeHost, handlers, type Fake } from '#tests/backend/support/host/helpers.ts';

const socket = process.env['AGENTLAB_TEST_QUEUE'];
const open: (Queue | Worker)[] = [];

afterAll(async () => {
  for (const q of open.toReversed()) await q.close();
});

// The four host queues, emptied (each check run has a Valkey of its own; the tests here run one after another).
async function queues(): Promise<Queues> {
  const conn = connection(socket);
  const out = {
    [HOST]: queueOf(HOST, conn),
    [REQUESTS]: queueOf(REQUESTS, conn),
    [CHORES]: queueOf(CHORES, conn),
    [NETWORK]: queueOf(NETWORK, conn),
  };
  for (const q of Object.values(out)) {
    open.push(q);
    await q.obliterate({ force: true });
    for (const s of await q.getJobSchedulers()) await q.removeJobScheduler(s.key);
  }
  return out;
}

async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (ok(value) || Date.now() > end) return value;
    await Bun.sleep(50);
  }
}

test('job ids are in order and never reused', () => {
  const a = newId('manage', 1);
  const b = newId('manage', 2);
  expect(a < b).toBe(true);
  expect(newId('manage', 1)).not.toBe(a);
  expect(a).toMatch(/^manage-1-[0-9a-f]{8}$/);
});

describe.skipIf(!socket)('on Valkey', () => {
  test("an agent's request is one job however often it is added; a cleanup waits once", async () => {
    const q = await queues();
    const enqueue = enqueueOf(q);
    const request = { id: '1764720000000-0a0b0c0d', companion: 'helper', at: 1, action: 'restart' as const };
    const one = await enqueue.request('sara', request);
    const two = await enqueue.request('sara', request);
    expect(one).toEqual(two);
    expect(await q[REQUESTS].count()).toBe(1);
    await enqueue.janitor('disk at 92%');
    await enqueue.janitor('disk at 93%');
    expect(await q[CHORES].count()).toBe(1);
    // an agent's isolation never waits behind a long cleanup or upgrade: a queue of its own
    const fix = { container: 'agent-x', service: 'agent', connect: [], disconnect: ['coolify'], agent: 'sara' };
    expect((await enqueue.joinNetworks(fix)).queue).toBe(NETWORK);
    await enqueue.joinNetworks(fix);
    expect(await q[NETWORK].count()).toBe(1);
  });

  test("schedules follow the cluster's times, and one runs now on demand", async () => {
    const q = await queues();
    const fake = fakeHost();
    const cfg = {
      ...fake.cfg,
      timezone: 'Asia/Riyadh',
      backups: { ...fake.cfg.backups, enabled: true, time: '02:15' },
      updates: { ...fake.cfg.updates, agentlab: 'daily' as const, time: '04:00' },
    };
    await syncSchedules(q, cfg);
    const names = (await listSchedules(q, cfg)).map((s) => [s.name, s.pattern, typeof s.next]);
    expect(names).toEqual([
      ['janitor', '30 4,16 * * *', 'number'],
      ['backup', '15 2 * * *', 'number'],
      ['update', '0 4 * * *', 'number'],
      ['deps-upgrade', '15 5 * * *', 'number'],
    ]);
    const off = { ...cfg, backups: { ...cfg.backups, enabled: false } };
    await syncSchedules(q, off);
    expect((await listSchedules(q, off)).map((s) => s.name)).toEqual(['janitor', 'update', 'deps-upgrade']);
    expect(await q[HOST].getJobScheduler('backup')).toBeUndefined();
    const now = await runNow(q, off, 'janitor');
    expect(now.queue).toBe(CHORES);
    expect((await q[CHORES].getJob(now.id))?.data).toEqual({ why: 'from the hub' });
  });

  test("the hub's manage call runs agentctl in its unit; agentctl's no is the failed job's reason, and Retry runs it again", async () => {
    const q = await queues();
    const fake: Fake = fakeHost();
    let answer = { code: 1, text: 'error: omar is busy\n' };
    fake.answer = (cmd) => {
      if (cmd[0] === 'systemd-run') {
        const log = cmd.find((c) => c.startsWith('StandardOutput=append:'))?.slice('StandardOutput=append:'.length);
        appendFileSync(log ?? '', answer.text);
        writeFileSync(cmd[cmd.indexOf('-c') + 2] ?? '', `${answer.code}\n`);
      }
      return { code: 0, out: '' };
    };
    fake.host = { ...fake.host, enqueue: enqueueOf(q) };
    const worker = workerOf(
      HOST,
      handlers(fake.host, { pollMs: 10 }).filter((h) => h.def.queue === HOST),
      connection(socket),
    );
    open.push(worker);
    const services = watchRuntime(fake.host, q, enqueueOf(q).request);
    const server = await Effect.runPromise(hostApp(q, services));
    const res = await server.inject({
      method: 'POST',
      url: '/api/host/manage',
      payload: { by: 'admin@example.com', job: { op: 'agent.set', id: 'omar', cpus: '2' } },
    });
    const ref = res.json<{ queue: string; id: string }>();
    expect(ref.queue).toBe(HOST);
    interface Listed {
      jobs: { id: string; state: string; title: string; failedReason: string | null }[];
    }
    const listed = async () => (await server.inject({ method: 'GET', url: `/api/jobs?queue=${HOST}` })).json<Listed>();
    const failed = await until(listed, (l) => l.jobs.some((j) => j.state === 'failed'));
    expect(failed.jobs[0]).toMatchObject({
      id: ref.id,
      state: 'failed',
      title: 'Resize omar',
      failedReason: 'omar is busy',
    });
    const log = (await server.inject({ method: 'GET', url: `/api/host/jobs/log?id=${ref.id}` })).json<{
      text: string;
    }>();
    expect(log.text).toContain('$ agentctl agent set omar --cpus 2\nerror: omar is busy');
    answer = { code: 0, text: 'resized\n' };
    const retried = await server.inject({ method: 'POST', url: '/api/jobs/retry', payload: ref });
    expect(retried.statusCode).toBe(200);
    const done = await until(listed, (l) => l.jobs.some((j) => j.state === 'completed'));
    expect(done.jobs[0]?.state).toBe('completed');
    expect(fake.host.events.list(['agents']).map((e) => e.title)).toEqual(['Resize omar done', 'Resize omar failed']);
    await server.close();
    await services.dispose();
  });
});
