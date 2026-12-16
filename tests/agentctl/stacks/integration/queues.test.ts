// A queue's snapshot as a named Valkey user: a person's channels queue lets its default user only ping, so the
// backup asks for the snapshot as the channels service's user.
import { RedisClient } from 'bun';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { SERVICE_QUEUE_USER } from '@agentlab/core/channels';
import * as config from '#tests/agentctl/support/config.ts';
import { Effect } from 'effect';
import { BackupsCopyService } from '#agentctl/src/features/backups/index.ts';
import {
  StacksQueuesService,
  type queues,
  type StacksDeploy,
  type StacksQueues,
} from '#agentctl/src/features/stacks/index.ts';
import * as channels from '#agentctl/src/features/stacks/utils/channels.ts';
import { BASE, raw, tempDir } from '#tests/agentctl/support/helpers.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';

const socket = process.env['AGENTLAB_TEST_QUEUE'];
const PING_ONLY = 'snapshot-test-ping-only';
const SERVICE = 'snapshot-test-service';
const password = (user: string): string => `test-password-of-${user}`;
const as = (user: string): queues.Auth => ({ user, password: password(user) });
// why a call was refused, or '' when it went through
const refusal = async (call: Promise<unknown>): Promise<string> => call.then(() => '', String);

// the copy service over the real files: the password's key is all it reads here
const copy = BackupsCopyService.make(utilWith(), {} as StacksDeploy, {} as StacksQueues);
const queueService = StacksQueuesService.make(utilWith());
const command = (target: string, args: string[], timeoutS: number, auth?: queues.Auth) =>
  Effect.runPromise(queueService.command(target, args, timeoutS, auth));
const snapshot = (target: string, auth: queues.Auth, waitS: number) =>
  Effect.runPromise(queueService.snapshot(target, auth, waitS));

describe("who a queue's snapshot runs as", () => {
  test("a person's channels queue: the service's user with its password; any other queue: the default user", () => {
    const [d, done] = tempDir();
    try {
      const cfg = config.resolve(
        raw(`${BASE}\n[[companions]]\nname = "leafy"\nagent = "sara"\n`, { cluster__data: d }),
      );
      const who = channels.people(cfg)[0] ?? '';
      const key = channels.queueKey(cfg, who, SERVICE_QUEUE_USER);
      const name = channels.queueName(who);
      const auth = (queue: string): queues.Auth | undefined => Effect.runSync(copy.queueAuth(cfg, queue));
      expect(() => auth(name)).toThrow('password');
      mkdirSync(dirname(key), { recursive: true });
      writeFileSync(key, 'the-service-password\n');
      expect(auth(name)).toEqual({ user: SERVICE_QUEUE_USER, password: 'the-service-password' });
      expect(auth('hub')).toBeUndefined();
      expect(auth('companion-leafy')).toBeUndefined();
    } finally {
      done();
    }
  });
});

describe.skipIf(!socket)('on a real Valkey with an ACL', () => {
  let admin: RedisClient;

  beforeAll(async () => {
    admin = new RedisClient(`redis+unix://${socket ?? ''}`);
    // the channels queue's rules (channels.queueAcl): one user that may only ping, the service's that may run anything
    const users: [string, string][] = [
      [PING_ONLY, 'resetkeys resetchannels -@all +ping'],
      [SERVICE, '~* &* +@all'],
    ];
    for (const [user, rules] of users) {
      await admin.send('ACL', ['SETUSER', user, 'reset', 'on', `>${password(user)}`, ...rules.split(' ')]);
    }
  });

  afterAll(async () => {
    for (const user of [PING_ONLY, SERVICE]) await admin.send('ACL', ['DELUSER', user]);
    admin.close();
  });

  test('a command runs as the given user: refused under one that may only ping, a wrong password refused', async () => {
    const target = socket ?? '';
    expect(await command(target, ['PING'], 10, as(PING_ONLY))).toBe('PONG');
    expect(await refusal(command(target, ['LASTSAVE'], 10, as(PING_ONLY)))).toMatch(/NOPERM/);
    expect(await refusal(command(target, ['PING'], 10, { user: SERVICE, password: 'wrong' }))).toMatch(/WRONGPASS/);
    expect(await command(target, ['LASTSAVE'], 10, as(SERVICE))).toBeNumber();
  });

  test("the snapshot runs as the service's user", async () => {
    // LASTSAVE counts seconds: one apart from any save before it, so the new one shows
    await Bun.sleep(1100);
    expect(await refusal(snapshot(socket ?? '', as(PING_ONLY), 5))).toMatch(/NOPERM/);
    expect(await refusal(snapshot(socket ?? '', as(SERVICE), 30))).toBe('');
  }, 40_000);
});
