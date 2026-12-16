// PR watches from chat: the owner's `watch <PR>` (code, no model) starts one on their agent; its notices come back
// where it was asked, the owner's buttons relayed and no one else's.
import { OWNER, bot, click, fresh, receive } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { Client } from '@agentlab/core';
import type { Notice, watchBridge } from '@agentlab/core/watch';
import { ID } from '#tests/backend/support/companion/env.ts';
import { routing } from '#backend/src/features/companions/index.ts';
import type { Json } from '#backend/src/features/tasks/index.ts';
import * as watches from '#backend/src/features/watches/utils/chat-command.ts';

type Calls = Client<typeof watchBridge>;
let started: Parameters<Calls['start']>[0][];
let startedMany: Parameters<Calls['startMany']>[0][];
let left: { pr: string; why: string }[];
let acted: Parameters<Calls['act']>[0][];
let taken: string[];
let waiting: Notice[];
let again: boolean;

beforeEach(async () => {
  await fresh();
  started = [];
  startedMany = [];
  left = [];
  acted = [];
  taken = [];
  waiting = [];
  again = false;
  const fake: Pick<Calls, 'start' | 'startMany' | 'notices' | 'taken' | 'act'> = {
    start: (input) => {
      started.push(input);
      return Promise.resolve({ id: 'w1', repo: 'acme/api', number: 7, hours: input.hours ?? 4, again });
    },
    startMany: (input) => {
      startedMany.push(input);
      const made = input.prs.map((pr, i) => ({
        id: `w${i + 1}`,
        repo: 'acme/api',
        number: Number(/(\d+)$/.exec(pr)?.[1]),
        hours: input.hours ?? 4,
        again: false,
      }));
      return Promise.resolve({ batch: 'b1', started: made, left });
    },
    notices: () => Promise.resolve({ items: waiting.filter((n) => !taken.includes(n.id)) }),
    taken: ({ id }) => {
      taken.push(id);
      return Promise.resolve({ ok: true as const });
    },
    act: (input) => {
      acted.push(input);
      return Promise.resolve({ message: 'Merging.' });
    },
  };
  watches.useCalls(fake);
});

afterEach(() => {
  watches.useCalls(null);
  mock.restore();
});

let seq = 300;
async function say(text: string, who: string = OWNER, channel = 'D_OWNER'): Promise<string> {
  seq += 1;
  const ev: Json = { channel, ts: `${seq}.1`, user: who, text };
  const before = bot.messages.length;
  await receive((m) => routing.route(m), ev, channel !== 'D_OWNER');
  await Bun.sleep(5);
  return bot.messages
    .slice(before)
    .map((m) => String(m['text']))
    .join('\n');
}

const notice = (id: string, extra: Partial<Notice> = {}): Notice => ({
  id,
  watch: 'w1',
  kind: 'hit',
  text: `notice ${id}`,
  called: null,
  buttons: [],
  ...extra,
});

test('watch <PR> [hours], in the owner words; anything else is not one', () => {
  expect(watches.parse('watch https://github.com/acme/api/pull/7 3h')).toEqual({
    prs: ['https://github.com/acme/api/pull/7'],
    hours: 3,
  });
  expect(watches.parse('watch <https://github.com/acme/api/pull/7|#7> for 2 hours')).toEqual({
    prs: ['https://github.com/acme/api/pull/7'],
    hours: 2,
  });
  expect(watches.parse('Watch acme/api#7')).toEqual({ prs: ['acme/api#7'], hours: undefined });
  expect(watches.parse('watch the payments PR')).toBeNull();
  expect(watches.parse('watch acme/api#7 and tell me')).toBeNull();
});

test('watch #a #b #c: several PRs, a bare number taking the repo of the full reference beside it', () => {
  expect(watches.parse('watch acme/api#7 #8 #9 2h')).toEqual({
    prs: ['acme/api#7', 'acme/api#8', 'acme/api#9'],
    hours: 2,
  });
  expect(
    watches.parse('watch <https://github.com/acme/api/pull/7|#7> <https://github.com/acme/web/pull/3|#3>'),
  ).toEqual({ prs: ['https://github.com/acme/api/pull/7', 'https://github.com/acme/web/pull/3'], hours: undefined });
  expect(watches.parse('watch #7 #8')).toBeNull(); // no repo to take
  expect(watches.parse('watch acme/api#7 #8 and the rest')).toBeNull();
});

test('several PRs start as one batch where they were asked; a PR left out and one already going are said', async () => {
  left = [{ pr: 'acme/api#9', why: 'it was closed without merging' }];
  const said = await say('watch acme/api#7 #8 #9 3h');
  expect(started).toEqual([]);
  expect(startedMany).toEqual([
    {
      prs: ['acme/api#7', 'acme/api#8', 'acme/api#9'],
      hours: 3,
      called: { companion: ID, app: 'slack', channel: 'D_OWNER', thread: `${seq}.1` },
      by: 'the owner in Slack',
    },
  ]);
  expect(said).toBe('Left out: acme/api#9 (it was closed without merging)');
});

test('Stop all on a batch’s notice stops every PR of it, Stop on one notice only that PR', async () => {
  const at = { channel: 'C_TEAM', thread: '50.1' };
  await watches.pressed({ ...at, action: 'watch_stop', value: 'w1|all' });
  await watches.pressed({ ...at, action: 'watch_stop', value: 'w1|' });
  expect(acted).toEqual([
    { id: 'w1', action: 'stop', all: true, by: 'the owner in Slack' },
    { id: 'w1', action: 'stop', by: 'the owner in Slack' },
  ]);
});

test('the owner starts a watch where they asked; its first notice is posted there', async () => {
  const called = { companion: ID, app: 'slack', channel: 'D_OWNER', thread: `${seq + 1}.1` };
  waiting = [notice('n1', { kind: 'started', text: 'Watching #7 to production.', called })];
  const said = await say('watch https://github.com/acme/api/pull/7 3h');
  expect(started).toEqual([{ pr: 'https://github.com/acme/api/pull/7', hours: 3, called, by: 'the owner in Slack' }]);
  expect([said, taken]).toEqual(['Watching #7 to production.', ['n1']]);
});

test('a notice of a watch asked from T3, the hub or another companion is never posted here', async () => {
  waiting = [
    notice('n1'),
    notice('n2', { called: { companion: 'another', app: 'slack', channel: 'C_TEAM', thread: null } }),
  ];
  const before = bot.messages.length;
  await watches.tick();
  expect([bot.messages.length - before, taken]).toEqual([0, []]);
});

test('a watch already going is said so', async () => {
  again = true;
  expect(await say('watch acme/api#7')).toBe('Already watching acme/api#7.');
});

test('a colleague without access cannot start one', async () => {
  await say('watch acme/api#7', 'U_COLLEAGUE', 'C_TEAM');
  expect(started).toEqual([]);
});

test('notices go where their watch was asked, with the owner buttons; only the owner presses them', async () => {
  const called = { companion: ID, app: 'slack', channel: 'C_TEAM', thread: '50.1' };
  waiting = [
    notice('n2', {
      kind: 'fix',
      text: 'Fix for #7 is ready. Merge it?',
      called,
      buttons: [
        { action: 'merge', label: 'Merge', hit: 'h1', seen: 'c1' },
        { action: 'decline', label: 'Not now', hit: 'h1', seen: '' },
      ],
    }),
    notice('n3', { called: { ...called, app: 'telegram' } }), // an app this companion doesn't run: left for later
  ];
  await watches.tick();
  const last = bot.messages.at(-1);
  expect([last?.['channel'], last?.['thread_ts'], last?.['text'], taken]).toEqual([
    'C_TEAM',
    '50.1',
    'Fix for #7 is ready. Merge it?',
    ['n2'],
  ]);
  // the Merge button's value names the commit it shows, which its approval is signed with
  expect(JSON.stringify(last?.['blocks'])).toContain('"value":"w1|h1|c1"');
  await click('watch_merge', 'U_COLLEAGUE');
  expect(acted).toEqual([]);
  await click('watch_merge');
  expect(acted).toEqual([{ id: 'w1', action: 'merge', hit: 'h1', by: 'the owner in Slack', approval: '' }]);
  expect(bot.messages.at(-1)?.['text']).toBe('Merging.');
  // the merge waits 6 s on the agent: its answer has an Undo, the owner's only
  expect(JSON.stringify(bot.messages.at(-1)?.['blocks'])).toContain('watch_undo');
  await click('watch_undo', 'U_COLLEAGUE');
  await click('watch_undo');
  expect(acted.at(-1)).toEqual({ id: 'w1', action: 'undo', hit: 'h1', by: 'the owner in Slack', approval: '' });
});

test('Allow, Merge and Undo carry the approval their press came with; Not now and Stop need none', async () => {
  const at = { channel: 'C_TEAM', thread: '50.1' };
  await watches.pressed({ ...at, action: 'watch_confirm', value: 'w1|', approval: 'signed-1' });
  await watches.pressed({ ...at, action: 'watch_merge', value: 'w1|h1', approval: 'signed-2' });
  await watches.pressed({ ...at, action: 'watch_decline', value: 'w1|h1', approval: 'signed-3' });
  await watches.pressed({ ...at, action: 'watch_stop', value: 'w1|' });
  expect(acted).toEqual([
    { id: 'w1', action: 'confirm', by: 'the owner in Slack', approval: 'signed-1' },
    { id: 'w1', action: 'merge', hit: 'h1', by: 'the owner in Slack', approval: 'signed-2' },
    { id: 'w1', action: 'decline', hit: 'h1', by: 'the owner in Slack' },
    { id: 'w1', action: 'stop', by: 'the owner in Slack' },
  ]);
});

test('a press the channels service could not sign says why at once, and nothing is asked of the agent', async () => {
  const at = { channel: 'C_TEAM', thread: '50.1' };
  const unsigned = 'approval key not installed: run agentctl update';
  await watches.pressed({ ...at, action: 'watch_merge', value: 'w1|h1|c1', unsigned });
  expect([acted, bot.messages.at(-1)?.['text']]).toEqual([[], `Couldn't do that: ${unsigned}.`]);
});
