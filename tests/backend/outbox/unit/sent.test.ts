// Every message that reaches a person or channel is recorded once, as it was sent (the messages table, which the hub's
// Sent list reads), whichever path sent it; a message that never went is not recorded.
import { click, fresh, ROUTE, slack } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { messages } from '@agentlab/platform/companion/tables';
import { chat, send, useSlack } from '#backend/src/features/channels/index.ts';
import { COMP } from '#tests/backend/support/companion/env.ts';
import { notices, outbox } from '#backend/src/features/outbox/index.ts';
import { keyOf, machine, newTask, type Task } from '#backend/src/features/tasks/index.ts';
import { agentSends } from '#tests/backend/support/companion/helpers-tasks.ts';

beforeEach(async () => {
  await fresh();
  useSlack(slack);
  COMP.db.delete(messages).run();
});
afterEach(() => {
  mock.restore();
});

const everything = () => COMP.db.select().from(messages).all();
// what went to people and channels: a notice to the owner is recorded too, and read apart
const recorded = () => everything().filter((m) => m.source !== 'notice');

function taskIn(channel = 'C_TECH', thread = '300.1', guest: string | null = null): Task {
  const t = newTask(channel, thread, 'T1', 'logo', `${channel}-${thread}`, thread, null, ROUTE, {
    party: machine.partyOf(guest),
  });
  if (guest) machine.openCase(t, 'own', { ch: 'D_OWNER', ts: '900.1' }, { ch: 'D_OWNER', ts: '899.1' });
  machine.beginTurn(t, guest ? 'colleague' : 'owner', 'thread');
  chat.heard(channel, thread, thread, guest); // the message that started it, as the listener heard it
  mkdirSync(join(outbox.outboxFolder(), t.outbox), { recursive: true });
  return t;
}

test('a message to a channel is recorded once, with its text and the link to it', async () => {
  const t = taskIn();
  await agentSends(t, [{ type: 'message', to: '#ask-tech', text: 'Release today!' }]);
  const [one, ...others] = recorded();
  expect(others).toEqual([]);
  expect(one).toMatchObject({ source: 'post', task: keyOf(t), to: '#ask-tech', text: 'Release today!', ok: true });
  expect(one?.title).toContain('posted in');
  expect(one?.link).toContain('C_TECH');
});

test('a message to someone by DM is recorded when the owner sends it, with its files and the link to that DM', async () => {
  const t = taskIn();
  writeFileSync(join(outbox.outboxFolder(), t.outbox, 'sheet.xlsx'), 'x');
  await agentSends(t, [{ type: 'message', to: 'Ali', text: 'The sheet.', files: ['sheet.xlsx'] }]);
  expect(recorded()).toEqual([]); // it waits for the owner's yes: nothing went
  await click('post_send');
  const [one, ...others] = recorded();
  expect(others).toEqual([]);
  expect(one).toMatchObject({ source: 'post', text: 'The sheet.', files: ['sheet.xlsx'] });
  expect(one?.link).toContain('/archives/D_U_ALI/p');
});

test("a message to a case's colleague is recorded once, in the case it belongs to", async () => {
  const t = taskIn('C_TECH', '300.1', 'U_ALEX');
  await agentSends(t, [{ type: 'message', to: 'colleague', text: 'Logo is bigger now' }]);
  const [one, ...others] = recorded();
  expect(others).toEqual([]);
  expect(one).toMatchObject({ source: 'message', task: keyOf(t), text: 'Logo is bigger now', ok: true });
});

test('a message the owner has not approved, or that was refused, is not recorded', async () => {
  const t = taskIn('C_TECH', '300.1', 'U_ALEX');
  await agentSends(t, [{ type: 'message', to: '#random', text: 'Needs the owner first' }]); // a preview card only
  await agentSends(t, [{ type: 'message', to: 'nobody at all', text: 'No such person' }]);
  expect(recorded()).toEqual([]);
});

test('send records every message, with where it is, and a refused one with why, so the owner sees what did not go', async () => {
  await chat.openDm('U_ALI'); // Ali's private chat, as the sender opened it
  const sent = await send({
    source: 'reminder',
    to: 'Ali',
    title: 'Reminded Ali',
    text: 'The release waits',
    channel: 'D_U_ALI',
    thread: null,
    audience: 'asker',
    person: 'U_ALI',
    post: { md: 'The release waits' },
  });
  expect(sent).toBeTruthy();
  expect(recorded()).toMatchObject([
    { source: 'reminder', to: 'Ali', text: 'The release waits', ok: true, channel: 'D_U_ALI', ts: sent, why: '' },
  ]);
  expect(recorded()[0]?.link).toContain('/archives/D_U_ALI/p');
  spyOn(chat, 'post').mockResolvedValue(null);
  spyOn(chat, 'lastError').mockReturnValue('channel_not_found');
  COMP.db.delete(messages).run();
  const refused = await send({
    source: 'reminder',
    to: 'Ali',
    title: 'Reminded Ali',
    channel: 'D_U_ALI',
    thread: null,
    audience: 'asker',
    person: 'U_ALI',
  });
  expect(refused).toBeNull();
  expect(recorded()).toMatchObject([
    { source: 'reminder', to: 'Ali', ok: false, channel: 'D_U_ALI', ts: null, why: 'channel_not_found' },
  ]);
});

test('a message of files alone is recorded once its files are up, and a failed upload records it as not sent', async () => {
  await chat.openDm('U_ALI');
  const names = await send({
    source: 'post',
    to: 'Ali',
    title: 'Files for Ali',
    channel: 'D_U_ALI',
    thread: null,
    audience: 'asker',
    person: 'U_ALI',
    filesOnly: true,
    upload: () => Promise.resolve(['sheet.xlsx']),
  });
  expect(names).toBe('');
  expect(recorded()).toMatchObject([{ files: ['sheet.xlsx'], ok: true, ts: null }]);
  COMP.db.delete(messages).run();
  const failed = await send({
    source: 'post',
    to: 'Ali',
    title: 'Files for Ali',
    channel: 'D_U_ALI',
    thread: null,
    audience: 'asker',
    person: 'U_ALI',
    filesOnly: true,
    upload: () => Promise.reject(new Error('file too big')),
  }).catch((error: unknown) => error);
  expect(failed).toEqual(new Error('file too big'));
  expect(recorded()).toMatchObject([{ ok: false, why: 'file too big' }]);
});

test('a message the companion posts to the owner is recorded as a notice, whichever feature posted it', async () => {
  const t = taskIn('C_TECH', '300.1', 'U_ALEX');
  await agentSends(t, [{ type: 'message', to: '#random', text: 'Needs the owner first' }]); // a preview card only
  const card = everything().filter((m) => m.source === 'notice');
  expect(card).toMatchObject([{ to: 'you', ok: true, task: keyOf(t) }]);
  expect(card[0]?.ts).toBeTruthy();
});

test('no path writes a sent activity event by hand: the messages table is the one record, the feed reads it', () => {
  const root = join(import.meta.dir, '../../../../apps/backend/src');
  const by = /\.event\(\s*['"](sent|files)['"]/;
  const found = [...new Bun.Glob('**/*.ts').scanSync(root)].filter((f) => by.test(readFileSync(join(root, f), 'utf8')));
  expect(found).toEqual([]);
});

test("the hub's test message is recorded as a notice to the owner", async () => {
  await notices.test('slack');
  const [one, ...others] = everything();
  expect(others).toEqual([]);
  expect(one).toMatchObject({ source: 'notice', to: 'you' });
  expect(one?.title).toStartWith('Test message on');
});
