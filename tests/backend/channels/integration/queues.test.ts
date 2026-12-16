// The queues on a real Valkey (scripts/check.sh starts one and sets AGENTLAB_TEST_QUEUE; a database of its own here):
// an inbound event delivered twice is one job, in the companion's own queue; a send queued twice under one key runs
// once, its result is the message ts, a send to a channel that is not live yet waits and is tried again, and a send the
// channel holds for its turn waits delayed (not failed) and goes in order, its sender still waiting for the result.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { inboundQueue, outboundQueue, type Inbound, type Outbound, type Sent } from '@agentlab/core/channels';
import { add, connection, queueOf } from '@agentlab/platform/queue';
import type { ConnectionOptions, Queue, Worker } from 'bullmq';
import { Effect } from 'effect';
import { Held, NotLive } from '#backend/src/features/channels/errors.ts';
import { ChannelsJobs, type QueueSink } from '#backend/src/features/channels/jobs.ts';
import { outboundJob } from '#backend/src/features/channels/utils/channel-jobs.ts';
import { Outbox } from '#backend/src/features/channels/utils/link.ts';

const socket = process.env['AGENTLAB_TEST_QUEUE'];
const channelJobs = Effect.runSync(ChannelsJobs.make);

async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (ok(value) || Date.now() > end) return value;
    await Bun.sleep(50);
  }
}

const message = (text: string): Inbound => ({
  kind: 'message',
  channel: 'home-slack',
  message: {
    channel: 'D1',
    ts: '100.1',
    thread: null,
    user: 'U1',
    text,
    raw_text: text,
    files: [],
    mentioned: false,
    dm: true,
    bot: false,
    native: null,
  },
  lookups: [],
});

describe.skipIf(!socket)('on a real queue', () => {
  let conn: ConnectionOptions;
  let sink: QueueSink;
  const queues: Queue[] = [];
  const workers: Worker[] = [];

  beforeAll(async () => {
    conn = { ...connection(socket), db: 11 };
    for (const name of [inboundQueue('leafy'), inboundQueue('sage'), outboundQueue('home-slack', 'leafy')]) {
      const q = queueOf(name, conn);
      await q.obliterate({ force: true });
      queues.push(q);
    }
    sink = channelJobs.sink(conn);
  });

  afterAll(async () => {
    for (const w of workers) await w.close();
    await sink.close();
    for (const q of queues) await q.close();
  });

  test("an event delivered twice under one id is one job, in its companion's queue only", async () => {
    await sink.deliver('leafy', message('hi'), 'home-slack.D1.100_1');
    await sink.deliver('leafy', message('hi again'), 'home-slack.D1.100_1');
    const [leafy, sage] = queues as [Queue, Queue];
    const jobs = await leafy.getJobs(['waiting']);
    const texts = jobs.map((j) => {
      const data = j.data as Inbound;
      return data.kind === 'message' ? data.message.text : data.kind;
    });
    expect(texts).toEqual(['hi']);
    expect(await sage.getJobCounts('waiting')).toEqual({ waiting: 0 });
  });

  test('a send queued twice under one key runs once; one not live yet waits and goes once the channel is', async () => {
    const out = queues[2] as Queue;
    const ran: Outbound[] = [];
    let live = false;
    workers.push(
      channelJobs.sendWorker('home-slack', 'leafy', conn, (data): Promise<Sent> => {
        if (!live) return Promise.reject(new NotLive({ state: 'connecting' }));
        ran.push(data);
        return Promise.resolve({ ts: `${ran.length}.0`, thread: null, refused: null });
      }),
    );
    const def = outboundJob('home-slack', 'leafy');
    const send: Outbound = { send: { op: 'post', conversation: 'D1', thread: null, text: 'hi' } };
    await add(out, def, send, { jobId: 'leafy.answer-1', backoff: { type: 'fixed', delay: 100 } });
    await add(out, def, send, { jobId: 'leafy.answer-1' });
    const tried = await until(
      async () => (await out.getJob('leafy.answer-1'))?.attemptsMade ?? 0,
      (n) => n >= 1,
    );
    expect(tried).toBeGreaterThanOrEqual(1); // refused while connecting, kept for another try
    live = true;
    const done = await until(
      async () => out.getJob('leafy.answer-1'),
      (j) => j?.returnvalue !== undefined && j.returnvalue !== null,
    );
    expect(done?.returnvalue).toEqual({ ts: '1.0', thread: null, refused: null });
    expect(ran).toHaveLength(1);
  });

  test('sends the channel holds for their turns wait delayed, none failed, and go in order to senders that wait for them', async () => {
    const out = queueOf(outboundQueue('home-slack', 'sage'), conn);
    await out.obliterate({ force: true });
    queues.push(out);
    const turns: Record<string, number> = { one: 400, two: 700, three: 1000 }; // ms from the first try, as given
    const went: string[] = [];
    workers.push(
      channelJobs.sendWorker('home-slack', 'sage', conn, (data, job): Promise<Sent> => {
        const text = data.send.op === 'post' ? data.send.text : '';
        if (job.started === 1) return Promise.reject(new Held({ until: Date.now() + (turns[text] ?? 0) }));
        went.push(text);
        return Promise.resolve({ ts: `${went.length}.0`, thread: null, refused: null });
      }),
    );
    // a sender that waits 150 ms for the channel to take a send: a held one is still waited for, not taken back
    const outbox = new Outbox(conn, 'sage', 150);
    try {
      const results = ['one', 'two', 'three'].map(async (text) => {
        const job = await outbox.add('home-slack', { send: { op: 'post', conversation: 'D1', thread: null, text } });
        if (!job) throw new Error('not queued');
        return outbox.result('home-slack', job);
      });
      const delayed = await until(
        async () => (await out.getJobCounts('delayed', 'failed')) as Record<string, number>,
        (n) => n['delayed'] === 3,
      );
      expect(delayed).toEqual({ delayed: 3, failed: 0 });
      expect(went).toEqual([]);
      expect(await Promise.all(results)).toEqual([
        { ts: '1.0', thread: null, refused: null },
        { ts: '2.0', thread: null, refused: null },
        { ts: '3.0', thread: null, refused: null },
      ]);
      expect(went).toEqual(['one', 'two', 'three']);
      expect(await out.getJobCounts('failed')).toEqual({ failed: 0 });
    } finally {
      await outbox.close();
    }
  });
});
