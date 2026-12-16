// `watch <PR>` on WhatsApp: the owner's or someone with access's, only with the trigger word, answered where asked.
import { agent, freshWa, hear, say, setSettings } from './harness.ts';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { Client } from '@agentlab/core';
import type { watchBridge } from '@agentlab/core/watch';
import { FRIEND, GROUP, payload } from '@agentlab/platform/chat/whatsapp/fake';
import { ID } from '#tests/backend/support/companion/env.ts';
import * as watches from '#backend/src/features/watches/utils/chat-command.ts';

type Calls = Client<typeof watchBridge>;
let started: Parameters<Calls['start']>[0][];
let startedMany: Parameters<Calls['startMany']>[0][];

beforeEach(async () => {
  await freshWa();
  agent();
  started = [];
  startedMany = [];
  const fake: Pick<Calls, 'start' | 'startMany' | 'notices' | 'taken' | 'act'> = {
    start: (input) => {
      started.push(input);
      return Promise.resolve({ id: 'w1', repo: 'acme/api', number: 7, hours: 4, again: false });
    },
    startMany: (input) => {
      startedMany.push(input);
      return Promise.resolve({ batch: 'b1', started: [], left: [] });
    },
    notices: () => Promise.resolve({ items: [] }),
    taken: () => Promise.resolve({ ok: true as const }),
    act: () => Promise.resolve({ message: '' }),
  };
  watches.useCalls(fake);
});

afterEach(() => {
  watches.useCalls(null);
});

test('without the trigger it is an ordinary message, in any chat', async () => {
  await say('watch acme/api#7', { chat: FRIEND });
  await say('watch acme/api#7', { chat: GROUP });
  expect(started).toEqual([]);
});

test('with the trigger the owner starts one where they asked', async () => {
  await say('/leafy watch acme/api#7 2h', { chat: GROUP });
  const [s] = started;
  const called = s?.called;
  expect([started.length, s?.pr, s?.hours, s?.by, called?.companion, called?.app, called?.channel]).toEqual([
    1,
    'acme/api#7',
    2,
    'the owner in WhatsApp',
    ID,
    'whatsapp',
    GROUP,
  ]);
  expect(called?.thread).toMatch(/^\d+\.\d+$/); // the call's own message, its notices answered under it
});

test('someone the owner gave access starts one: their call approves a plan that only reads', async () => {
  setSettings({ access: [FRIEND] });
  await hear(payload('/leafy watch acme/api#7', { chat: FRIEND, fromMe: false, sender: FRIEND }));
  const by = started[0]?.by ?? '';
  expect([started.length, started[0]?.pr, by.endsWith(' in WhatsApp'), by.startsWith('the owner')]).toEqual([
    1,
    'acme/api#7',
    true,
    false,
  ]);
});

test('someone without access cannot start one', async () => {
  await hear(payload('/leafy watch acme/api#7', { chat: FRIEND, fromMe: false, sender: FRIEND }));
  expect(started).toEqual([]);
});
