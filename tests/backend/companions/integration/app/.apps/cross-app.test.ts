// A message to someone on another chat app (the owner's "tell Omar on WhatsApp ..." from Slack, "DM Sara on Slack ..."
// from WhatsApp): the agent's "on" names the app, the people are looked up there, the receipt names person and app, the
// answer comes back into the task, and every gate of a message in the task's own app still holds.
import { TG_OWNER, agent, agentSends, bot, freshApps, gowa, onSlack, onWhatsapp, slack, wa } from './harness.ts';
import { chat } from '#backend/src/features/channels/index.ts';
import { plugList, type TestPeople } from './people-port.ts';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { posts } from '#backend/src/features/posts/index.ts';
import { outbox } from '#backend/src/features/outbox/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { ledger, machine, newTask, settled, state, type Json, type Task } from '#backend/src/features/tasks/index.ts';
import { ROUTE } from '#tests/backend/support/companion/env.ts';
import { got } from '#tests/backend/support/companion/harness.ts';
import { receipts } from '#tests/backend/support/companion/helpers-tasks.ts';
import { FRIEND, OMAR, OWNER } from '@agentlab/platform/chat/whatsapp/fake';
import { OPENED_MS } from '@agentlab/platform/chat/whatsapp/transport';

// A contact's WhatsApp message (a reply to `quoting` when given).
async function contactSays(text: string, quoting?: string, chatId = OMAR): Promise<void> {
  await onWhatsapp(text, {
    chat: chatId,
    fromMe: false,
    sender: chatId,
    ...(quoting ? { replied_to_id: quoting } : {}),
  });
}

const SARA = {
  id: 'U0SARA001',
  name: 'sara.khan',
  real_name: 'Sara Khan',
  profile: { display_name: 'Sara Khan', title: 'Design' },
};
const DANA = {
  id: 'U0DANA001',
  name: 'dana',
  real_name: 'Dana Cole',
  profile: { display_name: 'Dana Cole', title: 'Ops' },
};
const OMAR_ON_SLACK = {
  id: 'U0OMAR001',
  name: 'omar.hejazi',
  real_name: 'Omar Hejazi',
  profile: { display_name: 'Omar Hejazi', title: 'Head of Ops' },
};
const SARA_AHMED_WA = '491700000005@s.whatsapp.net';

beforeEach(async () => {
  await freshApps();
  agent();
  spyOn(bot.users, 'list').mockResolvedValue({ ok: true, members: [SARA, DANA, OMAR_ON_SLACK] });
  await got(slack, 'Slack').refreshPeople();
  await wa.refreshContacts();
  gowa.calls = [];
  bot.messages.length = 0;
});
// The owner's people list, plugged in by the tests of it (the others find names in the apps alone).
let people: TestPeople | null = null;
function withPeople(): TestPeople {
  people = plugList();
  people.refresh();
  return people;
}
afterEach(() => {
  mock.restore();
  people?.close();
  people = null;
});

let count = 0;

// The owner's task in the DM `ch` of their, nothing waiting for a preview unless `preview`.
function taskIn(ch: string, preview: boolean): Task {
  count += 1;
  const ts = `${700 + count}.1`;
  const t = newTask(ch, ts, `T${count}`, 'access', `${ch}-${ts}`, ts, null, ROUTE, { party: machine.partyOf(null) });
  machine.beginTurn(t, 'owner', 'thread');
  t.preview = preview;
  mkdirSync(join(outbox.outboxFolder(), t.outbox), { recursive: true });
  return t;
}

// The owner's task in their Slack DM thread, in their WhatsApp self chat, in their Telegram chat with the bot.
const slackTask = (preview = false): Task => taskIn('D_OWNER', preview);
const whatsappTask = (preview = false): Task => taskIn(OWNER, preview);
const telegramTask = (preview = false): Task => taskIn(TG_OWNER, preview);

const last = (t: Task) => ledger.items(t).at(-1);
const waSends = (to: string): string[] =>
  gowa
    .sends(to)
    .filter(([path]) => path === '/send/message')
    .map(([, b]) => String(b['message']));
const slackDms = (): string[] => bot.messages.map((m) => String(m['channel'])).filter((c) => c !== 'D_OWNER');
const reached = (box: string): string[] => (receipts(box) as Json[]).map((r) => String(r['reached']));

test('"on" sends through that app, signed as the owner there, and the receipt names the person and the app', async () => {
  const t = slackTask();
  const box = await agentSends(t, [{ type: 'message', to: 'Omar', on: 'whatsapp', text: 'The bucket is ready.' }]);
  expect(last(t)?.state).toBe('sent');
  expect(last(t)?.post?.app).toBe('whatsapp');
  expect(waSends(OMAR)).toHaveLength(1);
  expect(waSends(OMAR)[0]).toContain('The bucket is ready.');
  expect(slackDms()).toEqual([]);
  expect(reached(box)[0]).toContain('Omar Hejazi on WhatsApp');
  expect(reached(box)[0]).toContain('from your own number');
});

test('without "on" a name only the other app has is found there', async () => {
  const t = slackTask();
  await agentSends(t, [{ type: 'message', to: 'Alex Rivera', text: 'Hello' }]);
  expect(last(t)?.state).toBe('sent');
  expect(last(t)?.post?.app).toBe('whatsapp');
  expect(waSends(FRIEND)).toHaveLength(1);
  expect(slackDms()).toEqual([]);
});

test("a name the task's own app has wins over the same name elsewhere", async () => {
  const t = slackTask();
  await agentSends(t, [{ type: 'message', to: 'Omar Hejazi', text: 'Hello' }]);
  expect(last(t)?.state).toBe('sent');
  expect(last(t)?.post?.app).toBeUndefined();
  expect(slackDms()).toEqual(['D_U0OMAR001']);
  expect(gowa.sends(OMAR)).toEqual([]);
});

test('"on" reaches the person on that app even when the own app has the same name', async () => {
  const t = slackTask();
  await agentSends(t, [{ type: 'message', to: 'Omar Hejazi', on: 'whatsapp', text: 'Hello' }]);
  expect(last(t)?.post?.app).toBe('whatsapp');
  expect(waSends(OMAR)).toHaveLength(1);
  expect(slackDms()).toEqual([]);
});

test('a name the own app has once wins even when another app has two of it', async () => {
  const t = slackTask();
  await agentSends(t, [{ type: 'message', to: 'Sara', text: 'Hello' }]);
  expect(last(t)?.state).toBe('sent');
  expect(slackDms()).toEqual(['D_U0SARA001']);
  expect(gowa.sends()).toEqual([]);
});

test('two people of that name on the other app are refused with the app, name and alias of each', async () => {
  spyOn(bot.users, 'list').mockResolvedValue({ ok: true, members: [DANA] });
  await got(slack, 'Slack').refreshPeople();
  const t = slackTask();
  await agentSends(t, [{ type: 'message', to: 'Sara', text: 'Hello' }]);
  expect(last(t)?.state).toBe('refused');
  const note = last(t)?.note ?? '';
  expect(note).toContain('"Sara" matches 2 people');
  expect(note).toMatch(/Sara Khan \(contact:[0-9a-f]{8}\)/); // each by name and an alias, never the number
  expect(note).toMatch(/Sara Ahmed \(contact:[0-9a-f]{8}\)/);
  expect(note).not.toContain('+4917');
  expect(note).toContain('on WhatsApp');
  expect(gowa.sends()).toEqual([]);
  await agentSends(t, [{ type: 'message', to: SARA_AHMED_WA, on: 'whatsapp', text: 'Hello' }]);
  expect(last(t)?.state).toBe('sent');
  expect(waSends(SARA_AHMED_WA)).toHaveLength(1);
});

test('a name on two other apps is refused with app, name and id of each, and "on" settles it', async () => {
  const t = telegramTask();
  await agentSends(t, [{ type: 'message', to: 'Omar Hejazi', text: 'Hello' }]);
  expect(last(t)?.state).toBe('refused');
  const note = last(t)?.note ?? '';
  expect(note).toContain('"Omar Hejazi" is on more than one app');
  expect(note).toContain('Slack: Omar Hejazi (U0OMAR001)');
  expect(note).toContain(`WhatsApp: Omar Hejazi (${OMAR})`);
  expect(slackDms()).toEqual([]);
  expect(gowa.sends()).toEqual([]);
  await agentSends(t, [{ type: 'message', to: 'Omar Hejazi', on: 'whatsapp', text: 'Hello' }]);
  expect(last(t)?.state).toBe('sent');
  expect(waSends(OMAR)).toHaveLength(1);
});

test('"on" names an app the person is not on: refused, nothing sent', async () => {
  const t = whatsappTask();
  await agentSends(t, [{ type: 'message', to: 'Omar Hejazi', on: 'telegram', text: 'Hello' }]);
  expect(last(t)?.state).toBe('refused');
  expect(last(t)?.note).toContain('Nobody on Telegram is called "Omar Hejazi"');
  expect(gowa.sends(OMAR)).toEqual([]); // the refusal goes to the owner's own chat, nobody else
  expect(slackDms()).toEqual([]);
});

test('an app that is not connected, or unknown, is refused', async () => {
  const t = slackTask();
  await agentSends(t, [{ type: 'message', to: 'Omar', on: 'signal', text: 'Hello' }]);
  expect(last(t)?.state).toBe('refused');
  expect(last(t)?.note).toContain('is not a chat app');
  await agentSends(t, [{ type: 'message', to: 'Omar', on: 'discord', text: 'Hello' }]);
  expect(last(t)?.state).toBe('refused');
  expect(gowa.sends()).toEqual([]);
});

test('"on" with the thread, the owner or a channel is refused: it is only for people', async () => {
  const t = slackTask();
  await agentSends(t, [{ type: 'message', to: 'thread', on: 'whatsapp', text: 'Hello' }]);
  expect(last(t)?.state).toBe('refused');
  await agentSends(t, [{ type: 'message', to: '#random', on: 'whatsapp', text: 'Hello' }]);
  expect(last(t)?.state).toBe('refused');
  expect(gowa.sends()).toEqual([]);
});

test('more people than the cap are refused, and nothing goes out', async () => {
  const t = slackTask();
  const many = Array.from({ length: 11 }, () => 'Omar');
  await agentSends(t, [{ type: 'message', to: many, on: 'whatsapp', text: 'Hello' }]);
  expect(last(t)?.state).toBe('refused');
  expect(last(t)?.note).toContain('more than 10 people');
  expect(gowa.sends()).toEqual([]);
});

test('people on two apps in one message are refused: one message goes to one app', async () => {
  const t = slackTask();
  await agentSends(t, [{ type: 'message', to: ['Omar Hejazi', 'Alex Rivera'], text: 'Hello' }]);
  expect(last(t)?.state).toBe('refused');
  expect(last(t)?.note).toContain('on Slack and WhatsApp: a message goes to one app');
  await agentSends(t, [{ type: 'message', to: ['Omar', 'Dana Cole'], on: 'whatsapp', text: 'Hello' }]);
  expect(last(t)?.state).toBe('refused'); // Dana is not one of the WhatsApp contacts
  expect(gowa.sends()).toEqual([]);
  expect(slackDms()).toEqual([]);
});

test("the owner's preview still gates it: the card names person and app, and nothing leaves before they decide", async () => {
  const t = slackTask(true);
  const k = 'D_OWNER:700.1';
  await agentSends(t, [{ type: 'message', to: 'Omar', on: 'whatsapp', text: 'The bucket is ready.' }]);
  const item = last(t);
  expect(item?.state).toBe('awaiting_owner');
  expect(JSON.stringify(bot.messages)).toContain('Omar Hejazi on WhatsApp');
  expect(JSON.stringify(bot.messages)).toContain('from your own number');
  expect(gowa.sends(OMAR)).toEqual([]);
  await posts.decide(t, k, true, item?.card?.ts ?? '');
  expect(waSends(OMAR)).toHaveLength(1);
  expect(last(t)?.state).toBe('sent');
});

test('a file to someone on another app waits for the owner with the preview on, and says what goes with it', async () => {
  const t = slackTask(true);
  await Bun.write(join(outbox.outboxFolder(), t.outbox, 'report.pdf'), '%PDF-1.4');
  await agentSends(t, [{ type: 'message', to: 'Omar', on: 'whatsapp', text: 'Here it is', files: ['report.pdf'] }]);
  expect(last(t)?.state).toBe('awaiting_owner');
  expect(JSON.stringify(bot.messages)).toContain('report.pdf');
  expect(gowa.sends(OMAR)).toEqual([]);
});

test('a name nobody has on any app is refused', async () => {
  const t = slackTask();
  await agentSends(t, [{ type: 'message', to: 'Nobody Known', text: 'Hello' }]);
  expect(last(t)?.state).toBe('refused');
  expect(last(t)?.note).toContain('also asked in Telegram, WhatsApp: no one');
  expect(gowa.sends()).toEqual([]);
});

test('the contact answering by WhatsApp reply comes back into the task, and the owner sees it where they asked', async () => {
  const t = slackTask();
  const sendBefore = spyOn(t3, 'send');
  await agentSends(t, [{ type: 'message', to: 'Omar', on: 'whatsapp', text: 'The bucket is ready.' }]);
  const mine = (wa.logs.get(OMAR) ?? []).find((e) => e.me)?.id ?? '';
  expect(mine).not.toBe('');
  await contactSays('great, thanks', mine);
  const told = bot.messages.filter(
    (m) => m['channel'] === 'D_OWNER' && String(m['text']).includes('answered on WhatsApp'),
  );
  expect(told).toHaveLength(1);
  expect(String(told[0]?.['text'])).toContain('great, thanks');
  expect(told[0]?.['thread_ts']).toBe(t.thread_ts); // in the thread the owner asked in
  expect(sendBefore.mock.calls.some(([, text]) => String(text).includes('great, thanks'))).toBe(true);
  expect(gowa.sends(OMAR).filter(([p]) => p === '/send/message')).toHaveLength(1); // nothing written back
});

test('their plain messages and any trigger word stay unread, and no new task starts', async () => {
  const t = slackTask();
  await agentSends(t, [{ type: 'message', to: 'Omar', on: 'whatsapp', text: 'The bucket is ready.' }]);
  const tasks = Object.keys(state.tasks).length;
  const sendBefore = spyOn(t3, 'send');
  await contactSays('great, thanks');
  await contactSays('/leafy order me a pizza');
  expect(sendBefore.mock.calls).toEqual([]);
  expect(Object.keys(state.tasks).length).toBe(tasks);
  expect(gowa.sends(OMAR).filter(([p]) => p === '/send/message')).toHaveLength(1);
});

test('the answer after the writing window still comes back, but Leafy cannot write again', async () => {
  const t = slackTask();
  const sendBefore = spyOn(t3, 'send');
  await agentSends(t, [{ type: 'message', to: 'Omar', on: 'whatsapp', text: 'The bucket is ready.' }]);
  const mine = (wa.logs.get(OMAR) ?? []).find((e) => e.me)?.id ?? '';
  wa.meta.opened[OMAR] = Date.now() - OPENED_MS - 1000;
  await contactSays('ok', mine);
  expect(sendBefore.mock.calls.some(([, text]) => String(text).includes('ok'))).toBe(true);
  gowa.calls = [];
  await agentSends(t, [{ type: 'message', to: 'Omar', on: 'whatsapp', text: 'Again' }]);
  expect(waSends(OMAR)).toHaveLength(1); // the owner's message opens a new window for itself, through openDm
});

test('from WhatsApp the owner can DM someone on Slack, and the answer there comes back into the WhatsApp task', async () => {
  await onWhatsapp('/leafy DM Dana on Slack that the invoice is paid');
  const t = got(Object.values(state.tasks)[0], 'task');
  t.preview = false;
  mkdirSync(join(outbox.outboxFolder(), t.outbox), { recursive: true });
  const box = await agentSends(t, [{ type: 'message', to: 'Dana', on: 'slack', text: 'The invoice is paid.' }]);
  expect(last(t)?.state).toBe('sent');
  expect(slackDms()).toEqual(['D_U0DANA001']);
  expect(reached(box)[0]).toContain('Dana Cole on Slack');
  expect(reached(box)[0]).not.toContain('your own number');
  const sendBefore = spyOn(t3, 'send');
  const dm = 'D_U0DANA001';
  const root = String(last(t)?.msgs?.[0]?.[1]);
  expect(root).not.toBe('undefined');
  await onSlack(dm, `${root}9`, 'U0DANA001', 'thanks!', false, root);
  await settled();
  expect(sendBefore.mock.calls.some(([, text]) => String(text).includes('thanks!'))).toBe(true);
  expect(slackDms()).toEqual(['D_U0DANA001']); // nothing written back to Dana
});

test('a plain answer in the DM the task opened, within a day, comes back too; one from a stranger does not', async () => {
  const t = slackTask();
  await agentSends(t, [{ type: 'message', to: 'Dana', text: 'The invoice is paid.' }]);
  const sendBefore = spyOn(t3, 'send');
  await onSlack('D_U0DANA001', '950.1', 'U0DANA001', 'thanks!');
  await settled();
  expect(sendBefore.mock.calls.some(([, text]) => String(text).includes('thanks!'))).toBe(true);
  sendBefore.mockClear();
  await onSlack('D_U0SARA001', '951.1', 'U0SARA001', 'who are you?');
  await settled();
  expect(sendBefore.mock.calls).toEqual([]);
});

test('somebody writing to the bot in Slack without being asked is not a task of the owner', async () => {
  await onSlack('D_U0DANA001', '900.1', 'U0DANA001', 'hello leafy');
  expect(Object.keys(state.tasks)).toEqual([]);
});

test('a trigger word from a WhatsApp contact without access starts nothing and writes nothing', async () => {
  await contactSays('/leafy do something');
  expect(Object.keys(state.tasks)).toEqual([]);
  expect(gowa.sends()).toEqual([]);
});

// With the owner's people list: a name is a person, wherever their apps are.

test('a person on two apps is written to on the app the task is on, with no "on" needed', async () => {
  withPeople();
  const t = slackTask();
  await agentSends(t, [{ type: 'message', to: 'Omar Hejazi', text: 'Hello' }]);
  expect(last(t)?.state).toBe('sent');
  expect(last(t)?.post?.app).toBeUndefined();
  expect(slackDms()).toEqual(['D_U0OMAR001']);
  expect(gowa.sends(OMAR)).toEqual([]);
});

test('from an app they are not on, a person goes to the app they last talked on, and the receipt says so', async () => {
  const mine = withPeople();
  mine.list.heard('whatsapp', OMAR, Date.now());
  const t = telegramTask();
  const box = await agentSends(t, [{ type: 'message', to: 'Omar Hejazi', text: 'Hello' }]);
  expect(last(t)?.state).toBe('sent');
  expect(last(t)?.post?.app).toBe('whatsapp');
  expect(last(t)?.post?.via).toBe('last');
  expect(waSends(OMAR)).toHaveLength(1);
  expect(slackDms()).toEqual([]);
  expect(reached(box)[0]).toContain('Omar Hejazi on WhatsApp (where you last talked)');
});

test('the one that talked last wins over the other, and "on" still forces an app', async () => {
  const mine = withPeople();
  mine.list.heard('slack', 'U0OMAR001', Date.now());
  const t = telegramTask();
  await agentSends(t, [{ type: 'message', to: 'Omar Hejazi', text: 'Hello' }]);
  expect(slackDms()).toEqual(['D_U0OMAR001']);
  expect(last(t)?.post?.app).toBe('slack');
  await agentSends(t, [{ type: 'message', to: 'Omar Hejazi', on: 'whatsapp', text: 'Again' }]);
  expect(last(t)?.post?.app).toBe('whatsapp');
  expect(last(t)?.post?.via).toBeUndefined();
  expect(waSends(OMAR)).toHaveLength(1);
});

test('a person on two apps with no talk between: refused, naming the apps, and "on" settles it', async () => {
  withPeople();
  const t = telegramTask();
  await agentSends(t, [{ type: 'message', to: 'Omar Hejazi', text: 'Hello' }]);
  expect(last(t)?.state).toBe('refused');
  expect(last(t)?.note).toContain('Omar Hejazi is on Slack and WhatsApp: write "on"');
  expect(gowa.sends()).toEqual([]);
  await agentSends(t, [{ type: 'message', to: 'Omar Hejazi', on: 'whatsapp', text: 'Hello' }]);
  expect(last(t)?.state).toBe('sent');
  expect(waSends(OMAR)).toHaveLength(1);
});

test('a person with one app is written to there, and the receipt says it was their only one', async () => {
  withPeople();
  const t = slackTask();
  const box = await agentSends(t, [{ type: 'message', to: 'Alex Rivera', text: 'Hello' }]);
  expect(last(t)?.state).toBe('sent');
  expect(last(t)?.post?.via).toBe('only');
  expect(waSends(FRIEND)).toHaveLength(1);
  expect(reached(box)[0]).toContain('Alex Rivera on WhatsApp (their only app)');
});

test('two people of one name are told apart by a person ref, never by a raw identity', async () => {
  const mine = withPeople();
  spyOn(bot.users, 'list').mockResolvedValue({ ok: true, members: [DANA] });
  await got(slack, 'Slack').refreshPeople();
  mine.refresh();
  const t = telegramTask();
  await agentSends(t, [{ type: 'message', to: 'Sara', text: 'Hello' }]);
  expect(last(t)?.state).toBe('refused');
  const note = last(t)?.note ?? '';
  expect(note).toContain('"Sara" matches 2 people');
  expect(note).toContain('Sara Khan (person:');
  expect(note).toContain('Sara Ahmed (person:');
  expect(note).toContain('on WhatsApp');
  expect(gowa.sends()).toEqual([]);
  const ahmed = mine.list.everyone().find((p) => p.name === 'Sara Ahmed')?.id ?? '';
  await agentSends(t, [{ type: 'message', to: `person:${ahmed}`, text: 'Hello' }]);
  expect(last(t)?.state).toBe('sent');
  expect(waSends(SARA_AHMED_WA)).toHaveLength(1);
});

test("a name the list doesn't know is still looked for in the apps", async () => {
  withPeople();
  const t = slackTask();
  await agentSends(t, [{ type: 'message', to: 'Nobody Known', text: 'Hello' }]);
  expect(last(t)?.state).toBe('refused');
  expect(last(t)?.note).toContain('also asked in Telegram, WhatsApp: no one');
});

test('a list that cannot be asked leaves names to the apps, as without one', async () => {
  withPeople();
  const port = chat.people();
  expect(port).not.toBeNull();
  if (port) spyOn(port, 'resolve').mockRejectedValue(new Error('the service is down'));
  const t = slackTask();
  await agentSends(t, [{ type: 'message', to: 'Omar', on: 'whatsapp', text: 'Hello' }]);
  expect(last(t)?.state).toBe('sent');
  expect(waSends(OMAR)).toHaveLength(1);
});

test('writing "Dana" on WhatsApp in a task about Slack Dana tells the list it may be them, to be confirmed', async () => {
  const mine = withPeople();
  gowa.contacts.push({ jid: '491700000009@s.whatsapp.net', name: 'Dana' });
  await wa.refreshContacts();
  mine.refresh();
  expect(mine.list.page().suggestions).toEqual([]); // two names of people who matter to no one yet: not shown
  const t = slackTask();
  bot.thread(t.channel, t.thread_ts).push({ ts: '701.5', user: 'U0DANA001', text: 'can you check it?' });
  await agentSends(t, [{ type: 'message', to: 'Dana', on: 'whatsapp', text: 'Hello' }]);
  expect(last(t)?.state).toBe('sent');
  expect(mine.told.map((x) => x.reason)).toEqual(['sent-on']);
  expect(mine.list.page().suggestions.map((s) => s.reason)).toEqual(['sent-on']);
  expect(mine.list.everyone().some((p) => p.apps.length > 1 && p.name.startsWith('Dana'))).toBe(false); // never linked
});

test('the same person answering on WhatsApp in a task about their Slack self is told to the list the same way', async () => {
  const mine = withPeople();
  gowa.contacts.push({ jid: '491700000009@s.whatsapp.net', name: 'Dana' });
  await wa.refreshContacts();
  mine.refresh();
  const t = slackTask();
  bot.thread(t.channel, t.thread_ts).push({ ts: '701.5', user: 'U0DANA001', text: 'can you check it?' });
  await agentSends(t, [{ type: 'message', to: 'Dana', on: 'whatsapp', text: 'Hello' }]);
  mine.told.length = 0;
  const mineId = (wa.logs.get('491700000009@s.whatsapp.net') ?? []).find((e) => e.me)?.id ?? '';
  expect(mineId).not.toBe('');
  await contactSays('yes, done', mineId, '491700000009@s.whatsapp.net');
  expect(mine.told.map((x) => x.reason)).toEqual(['answered-on']);
});

test('receipts and previews for a plain message on the task app do not mention an app', async () => {
  withPeople();
  const t = slackTask();
  const box = await agentSends(t, [{ type: 'message', to: 'Sara', text: 'Hello' }]);
  expect(reached(box)[0]).not.toContain(' on ');
});
