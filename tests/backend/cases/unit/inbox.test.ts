import {
  IDLE_RECORD,
  OWNER,
  ROUTE,
  bot,
  fresh,
  press,
  receive,
  setSettings,
  slack,
} from '#tests/backend/support/companion/harness.ts';
import { beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { NAME } from '#tests/backend/support/companion/env.ts';
import * as inbox from '#backend/src/features/cases/utils/inbox.ts';
import * as mirror from '#backend/src/features/cases/utils/mirror.ts';
import { reviewing as reviews } from '#backend/src/features/reviews/index.ts';
import { routing } from '#backend/src/features/companions/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import {
  key,
  machine,
  settled,
  state,
  tasking as tasks,
  type Json,
  type Task,
} from '#backend/src/features/tasks/index.ts';
import { agentSends, knowName } from '#tests/backend/support/companion/helpers-decisions.ts';

const ALEX = { kind: 'colleague', user: 'U_ALEX' } as const;
const K = key('C_REQ', '90.1');
let calls: unknown[][] = [];

// The requests channel set; tasks, follow-ups and reviews recorded instead of run.
function channel(): void {
  setSettings({ requests_channel: 'C_REQ' });
  delete state.inbox;
  calls = [];
  spyOn(tasks, 'start').mockImplementation((_ch, _tts, ts, text, _elsewhere, guest, approved) => {
    calls.push(['task', ts, text, guest, approved]);
    return Promise.resolve();
  });
  spyOn(tasks, 'followUp').mockImplementation((_task, text, _files, ts, _place, by) => {
    calls.push(['follow', ts, text, by]);
    return Promise.resolve();
  });
  spyOn(reviews, 'fromSlack').mockImplementation((_ch, _tts, ts, text, opts) => {
    if (!text.includes('github.com')) return Promise.resolve(false);
    calls.push(['review', ts, opts?.by ?? null]);
    return Promise.resolve(true);
  });
}

beforeEach(async () => {
  mock.restore();
  await fresh();
  for (const uid of [OWNER, 'U_ALEX', 'U_ALI']) await knowName(uid);
});

async function asked(
  opts: { ts?: string; text?: string; user?: string; thread?: string; tag?: boolean } = {},
): Promise<void> {
  const { ts = '90.1', text = 'please make the logo bigger', user = 'U_ALEX', thread, tag = true } = opts;
  const ev: Json = { channel: 'C_REQ', ts, user, text: tag ? `<@BCOMPANION> ${text}` : text };
  if (thread) ev['thread_ts'] = thread;
  await receive(routing.route, ev, tag);
}

function card(): (typeof bot.messages)[number] {
  const c = bot.messages.find((m) => m.channel === 'D_OWNER' && !m['thread_ts']);
  if (!c) throw new Error('no card');
  return c;
}

function lastCard(): Json {
  const c = bot.updates.at(-1);
  if (!c) throw new Error('no update');
  return c;
}

function blocks(m: Json | undefined): Json[] {
  return (m?.['blocks'] as Json[] | undefined) ?? [];
}

async function decide(approve: boolean): Promise<void> {
  await inbox.decide(K, approve);
  await settled();
}

test('an ask goes to the owner with approve and decline', async () => {
  channel();
  await asked();
  const head = String(blocks(card())[0]?.['text']);
  expect(head).toContain('**Alex** asked in <#C_REQ>');
  expect(head).toContain('logo bigger');
  const actions = blocks(lastCard()).at(-1)?.['elements'] as Json[];
  expect(actions.map((e) => e['action_id'])).toEqual(['inbox_approve', 'inbox_decline']);
  const ack = bot.messages.find((m) => m.channel === 'C_REQ');
  expect(ack?.['thread_ts']).toBe('90.1');
  expect(bot.text()).toContain('Sent to Sam for approval');
  expect(state.inbox?.[K]?.status).toBe('pending');
  expect(calls).toEqual([]);
});

test('approved it runs as their task in the thread', async () => {
  channel();
  await asked();
  await decide(true);
  expect(calls).toEqual([['task', '90.1', 'please make the logo bigger', 'U_ALEX', state.inbox?.[K]?.card]]);
  expect(bot.text()).toContain('Sam approved this. Starting now.');
  expect(blocks(lastCard()).map((b) => b['type'])).not.toContain('actions');
  await decide(false); // a second click changes nothing
  expect(bot.text()).not.toContain('declined');
});

test('an approved pr link is a review they follow', async () => {
  channel();
  await asked({ text: 'review https://github.com/example-org/app/pull/5922' });
  await decide(true);
  expect(calls).toEqual([['review', '90.1', 'U_ALEX']]);
});

test('declined they are told and nothing runs', async () => {
  channel();
  await asked();
  await decide(false);
  const told = bot.messages.findLast((m) => m.channel === 'C_REQ');
  expect(told?.['thread_ts']).toBe('90.1');
  expect(blocks(told)[0]?.['text']).toBe(':no_entry_sign: Sam declined this request.');
  expect(calls).toEqual([]);
});

async function ownerReplies(): Promise<void> {
  const head = card();
  const c = bot.messages.indexOf(head) + 1;
  await receive(
    routing.route,
    { channel: 'D_OWNER', ts: '91.1', thread_ts: `${c}.0`, user: OWNER, text: 'not this week' },
    false,
  );
}

test('the owners reply under the card reaches their thread', async () => {
  channel();
  await asked();
  await ownerReplies();
  const told = bot.messages.at(-1);
  expect([told?.channel, told?.['thread_ts']]).toEqual(['C_REQ', '90.1']);
  expect(blocks(told)[0]?.['text']).toBe('**Sam:** not this week');
});

test('an ask recorded before cards could move keeps its card in the requests channels app', async () => {
  channel();
  await asked();
  const a = state.inbox?.[K];
  expect(a?.dm).toBe('D_OWNER'); // as an older companion saved it: without
  delete a?.dm;
  await ownerReplies();
  expect(blocks(bot.messages.at(-1))[0]?.['text']).toBe('**Sam:** not this week'); // relayed
  await decide(false);
  expect(lastCard().channel).toBe('D_OWNER');
  expect(JSON.stringify(blocks(lastCard()))).toContain('Declined');
});

test('more from them while pending joins the ask', async () => {
  channel();
  await asked();
  await asked({ ts: '90.2', text: 'on mobile too', thread: '90.1' });
  await asked({ ts: '90.3', text: 'me too', user: 'U_ALI', thread: '90.1', tag: false }); // someone else's chatter
  await asked({ ts: '90.5', text: 'and the footer', thread: '90.1', tag: false }); // not tagged: just talk
  expect(state.inbox?.[K]?.text).toBe('please make the logo bigger\non mobile too');
  expect(bot.text()).toContain('**Alex** added:');
  expect(bot.text()).not.toContain('me too');
  await decide(true);
  expect(calls[0]?.[2]).toBe('please make the logo bigger\non mobile too');
});

// A colleague's task in their thread, as tasks.start would have made it (only what routing reads).
function theirTask(): void {
  state.tasks[K] = { channel: 'C_REQ', thread_ts: '90.1', party: ALEX } as unknown as Task;
}

test('after approval their replies steer the task', async () => {
  channel();
  await asked();
  await decide(true);
  theirTask();
  await asked({ ts: '90.4', text: 'make it green too', thread: '90.1' });
  expect(calls.at(-1)).toEqual(['follow', '90.4', '<@BCOMPANION> make it green too', 'U_ALEX']); // followUp drops the tag
});

for (const settings of [{}, { requests_channel: 'C_REQ', mode: 'owner' }]) {
  test(`nothing is taken without the channel or in dry run: ${JSON.stringify(settings)}`, async () => {
    channel();
    setSettings(settings);
    await asked();
    expect(state.inbox ?? {}).toEqual({});
    expect(bot.messages.some((m) => m.channel === 'D_OWNER')).toBe(false);
  });
}

test('only the owner can press the buttons', async () => {
  channel();
  await asked();
  await press({ user: { id: 'U_ALEX' }, actions: [{ action_id: 'inbox_approve', value: K }] });
  expect(state.inbox?.[K]?.status).toBe('pending');
  await press({ user: { id: OWNER }, actions: [{ action_id: 'inbox_approve', value: K }] });
  expect(state.inbox?.[K]?.status).toBe('approved');
});

test('untagged talk in the channel is left alone', async () => {
  channel();
  await asked({ tag: false });
  await asked({ ts: '92.1', text: 'what do you all think?', user: 'U_ALI', tag: false });
  expect(state.inbox ?? {}).toEqual({});
  expect(bot.messages).toEqual([]);
  expect(calls).toEqual([]);
});

test('after approval untagged replies are just talk', async () => {
  channel();
  await asked();
  await decide(true);
  theirTask();
  await asked({ ts: '90.6', text: 'nice, thanks', thread: '90.1', tag: false });
  expect(calls.at(-1)?.[0]).toBe('task');
});

test('their follow-ups carry a reminder to stay within what was approved', async () => {
  const sent: string[] = [];
  spyOn(t3, 'record').mockResolvedValue(IDLE_RECORD);
  spyOn(t3, 'send').mockImplementation((_tid, msg) => {
    sent.push(msg);
    return Promise.resolve({ ok: true });
  });
  const task = {
    channel: 'C_REQ',
    thread_ts: '90.1',
    thread: 'T',
    title: '',
    outbox: 'f',
    route: ROUTE,
    party: ALEX,
    case: {
      head: 'card',
      mode: 'private',
      copy: { ch: 'D_OWNER', ts: '5.0' }, // under the requests channel's card
      private: { ch: 'D_OWNER', ts: '6.0' },
    },
    trigger_ts: '90.1',
    prs: [],
    asked: [],
    options: {},
    line: null,
  } as unknown as Task;
  state.tasks[K] = task;
  mirror.begin(task);
  machine.beginTurn(task, 'colleague', 'thread');
  slack?.noticed(bot.say('C_REQ', '90.1', '90.9', 'U_ALEX', 'also export the customer list'));
  await tasks.followUp(task, 'also export the customer list', null, '90.9', 'thread', 'U_ALEX');
  await settled();
  expect(sent[0]).toStartWith('Alex: also export the customer list');
  expect(sent[0]).toContain('beyond what Sam approved');
  await agentSends(task, [{ type: 'message', to: 'Alex', text: 'Exported it: 120 rows.' }]);
  await tasks.reply(task, 'Sent Alex the export.');
  await settled();

  const thread = (ts: string): string[] =>
    bot.messages.filter((m) => m.channel === 'D_OWNER' && m['thread_ts'] === ts).map((m) => JSON.stringify(m));
  const copied = thread('5.0').filter((s) => s.includes('customer list') || s.includes('120 rows'));
  expect(copied[0]).toContain('*Alex*'); // the copy of the thread, in order
  expect(copied[0]).toContain('also export the customer list');
  expect(copied[1]).toContain(`*${NAME}*`);
  expect(copied[1]).toContain('Exported it: 120 rows.');
  expect(thread('5.0').some((s) => s.includes('Sent Alex the export'))).toBe(false); // the copy: the conversation only
  const words = thread('6.0').filter((s) => s.includes('Sent Alex the export'));
  expect(words).toHaveLength(1);
  expect(words[0]).toContain(`**${NAME} → you:**\\nSent Alex the export.`);
});
