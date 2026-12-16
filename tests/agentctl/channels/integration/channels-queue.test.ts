// A person's channels queue with the users agentctl renders, on a real Valkey (AGENTLAB_TEST_QUEUE; a database of its
// own here): a companion runs its own inbound queue and sends on its own outbound queues, and can neither read another
// companion's events nor send under another companion's name.
import { RedisClient } from 'bun';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Inbound, inboundQueue, Outbound, outboundQueue } from '@agentlab/core/channels';
import { add, connection, defineJob, eventsOf, handle, queueOf, stopWorkers, workerOf } from '@agentlab/platform/queue';
import type { ConnectionOptions, Queue, QueueEvents, Worker } from 'bullmq';
import { channels } from '#agentctl/src/features/stacks/index.ts';
import * as config from '#tests/agentctl/support/config.ts';
import { BASE, raw } from '#tests/agentctl/support/helpers.ts';

const socket = process.env['AGENTLAB_TEST_QUEUE'];
const DB = 12;
const SARA = config.person('sara@example.com');
const attach = (companion: string, isDefault: boolean): Record<string, unknown> => ({
  companion,
  name: companion,
  default: isDefault,
  triggers: [],
  access: [],
  hooks: `http://companion-${companion}:8792`,
  bare_ids: false,
});
const cfg = config.resolve(
  raw(`${BASE}\n[[companions]]\nname = "leafy"\nagent = "sara"\n[[companions]]\nname = "sage"\nagent = "sara"\n`),
  {},
  undefined,
  {
    channels: [
      {
        id: 'home-slack', // an own account, which both share
        app: 'whatsapp',
        owner: SARA,
        label: 'Home',
        attach: [attach('leafy', true), { ...attach('sage', false), triggers: ['/sage'] }],
      },
      { id: 'sage-slack', app: 'slack', owner: SARA, label: 'Sage', attach: [attach('sage', true)] },
    ],
  },
);

const password = (user: string): string => `test-password-of-${user}`;
const as = (user: string): ConnectionOptions => ({
  ...connection(socket, { username: user, password: password(user) }),
  db: DB,
});
// why a call was refused, or '' when it went through
const refusal = async (call: Promise<unknown>): Promise<string> => call.then(() => '', String);
const send = (text: string): Outbound => ({ send: { op: 'post', conversation: 'D1', thread: null, text } });
const outJob = (channel: string, companion: string) =>
  defineJob({ queue: outboundQueue(channel, companion), name: 'send', schema: Outbound, title: () => 'send' });
const inJob = (companion: string) =>
  defineJob({ queue: inboundQueue(companion), name: 'inbound', schema: Inbound, title: () => 'inbound' });

describe.skipIf(!socket)('on a real Valkey with the rendered users', () => {
  const opened: Queue[] = [];
  const events: QueueEvents[] = [];
  const workers: Worker[] = [];
  let admin: RedisClient;
  const users = channels.queueAcl(cfg, SARA).filter(([user]) => user !== 'default'); // the test server's stays open

  const open = (name: string, user: string): Queue => {
    const q = queueOf(name, as(user));
    opened.push(q);
    return q;
  };

  beforeAll(async () => {
    admin = new RedisClient(`redis+unix://${socket ?? ''}`);
    for (const [user, rules] of users) {
      await admin.send('ACL', ['SETUSER', user, 'reset', 'on', `>${password(user)}`, ...rules.split(' ')]);
    }
    const names = [inboundQueue('leafy'), inboundQueue('sage'), outboundQueue('home-slack', 'leafy')];
    for (const name of [...names, outboundQueue('home-slack', 'sage'), outboundQueue('sage-slack', 'sage')]) {
      const q = queueOf(name, { ...connection(socket), db: DB });
      await q.obliterate({ force: true });
      await q.close();
    }
  });

  afterAll(async () => {
    await stopWorkers(workers);
    for (const e of events) await e.close();
    for (const q of opened) await q.close();
    for (const [user] of users) await admin.send('ACL', ['DELUSER', user]);
    admin.close();
  });

  test("a companion's send reaches the service on its own queue, and it reads the result", async () => {
    workers.push(
      workerOf(
        outboundQueue('home-slack', 'leafy'),
        [
          handle(outJob('home-slack', 'leafy'), async () =>
            Promise.resolve({ ts: '1.0', thread: null, refused: null }),
          ),
        ],
        as('channels'),
      ),
    );
    const q = open(outboundQueue('home-slack', 'leafy'), 'companion-leafy');
    const e = eventsOf(outboundQueue('home-slack', 'leafy'), as('companion-leafy'));
    events.push(e);
    const job = await add(q, outJob('home-slack', 'leafy'), send('hi'), { jobId: 'k1' });
    expect(await job?.waitUntilFinished(e, 15_000)).toEqual({ ts: '1.0', thread: null, refused: null });
  });

  test('a companion can not send as another companion, nor on a channel it is not attached to', async () => {
    const other = open(outboundQueue('home-slack', 'sage'), 'companion-leafy');
    expect(await refusal(add(other, outJob('home-slack', 'sage'), send('as sage')))).toMatch(/NOPERM/);
    const detached = open(outboundQueue('sage-slack', 'leafy'), 'companion-leafy');
    expect(await refusal(add(detached, outJob('sage-slack', 'leafy'), send('elsewhere')))).toMatch(/NOPERM/);
  });

  test("a companion hears its own inbound events and can not read another companion's", async () => {
    const service = open(inboundQueue('sage'), 'channels');
    const event: Inbound = { kind: 'grant', channel: 'home-slack', user: 'U1', on: true };
    await add(service, inJob('sage'), event, { jobId: 'e1' });
    const peek = open(inboundQueue('sage'), 'companion-leafy');
    expect(await refusal(peek.getJobs(['waiting']))).toMatch(/NOPERM/);
    expect(await refusal(peek.getJob('e1'))).toMatch(/NOPERM/);
    const heard = Promise.withResolvers<Inbound>();
    const hear = async (ev: Inbound): Promise<void> => {
      heard.resolve(ev);
      return Promise.resolve();
    };
    workers.push(workerOf(inboundQueue('sage'), [handle(inJob('sage'), hear)], as('companion-sage')));
    expect(await heard.promise).toEqual(event);
  });
});
