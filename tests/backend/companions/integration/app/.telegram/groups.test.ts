// How the companion behaves in Telegram groups, by the owner's toggles on the hub (config.FEATURES): native mode,
// team groups and group access. (Group direct and the owner's thread per conversation: direct.test.ts.)
import {
  GROUP,
  OWNER,
  agent,
  api,
  body,
  fresh,
  joinGroup,
  say,
  sent,
  setFeatures,
  setSettings,
  tg,
} from './harness.ts';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { chat } from '#backend/src/features/channels/index.ts';
import { config } from '#tests/backend/support/companion/env.ts';
import { state, tasking as tasks, type Task } from '#backend/src/features/tasks/index.ts';
import { apiError, user } from '@agentlab/platform/chat/telegram/fake';

beforeEach(fresh);
afterEach(() => {
  mock.restore();
});

const STRANGER = user(2002, 'Mallory');
const FRIEND = user(3003, 'Alex');
const BOT = '@companion_bot';
const FOOTER = 'local · jaicome-apps · 3 min';

function onlyTask(): Task {
  const all = Object.values(state.tasks);
  expect(all).toHaveLength(1);
  return all[0] as Task;
}

// --- native: a member of the group, not a bot with footers --------------------------------------------------------

test('native: in a group the answer replies to the question itself, with no footer or helper lines', async () => {
  agent();
  setFeatures('telegram', { native: true });
  await joinGroup(GROUP);
  const root = await say(`${BOT} what is the build status?`, { chat: GROUP });
  const later = await say(`${BOT} and the deploy?`, {
    chat: GROUP,
    reply_to_message: { message_id: root, from: user() },
  });
  const task = onlyTask();
  api.calls.length = 0;
  await chat.noteOnly(String(GROUP['id']), String(root), ':jigsaw: Splitting this up: Scan logs');
  expect(sent(api)).toEqual([]); // a teammate doesn't announce its helpers
  await tasks.reply(task, 'Both are green.', FOOTER);
  const [[, p]] = sent(api) as [[string, Record<string, unknown>]];
  expect((p['reply_parameters'] as { message_id: number }).message_id).toBe(later); // not the chain's first message
  expect(JSON.stringify(p)).not.toContain('local · jaicome-apps');
  expect(body(p)).toContain('Both are green.');
});

test('without native a group answer keeps its footer and helper lines', async () => {
  agent();
  await joinGroup(GROUP);
  const root = await say(`${BOT} what is the build status?`, { chat: GROUP });
  const task = onlyTask();
  api.calls.length = 0;
  await chat.noteOnly(String(GROUP['id']), String(root), ':jigsaw: Splitting this up: Scan logs');
  expect(sent(api)).toHaveLength(1);
  api.calls.length = 0;
  await tasks.reply(task, 'Green.', FOOTER);
  expect(JSON.stringify(sent(api))).toContain('local · jaicome-apps');
});

test("native: a teammate's name in an answer becomes a mention, once", async () => {
  agent();
  setFeatures('telegram', { native: true });
  await joinGroup(GROUP);
  await say('I will send the chart of accounts', { chat: GROUP, frm: user(4004, 'M Rivera', '', 'mrivera') });
  await say('hello', { chat: GROUP, frm: FRIEND }); // Alex has no @username
  await say(`${BOT} what is left?`, { chat: GROUP });
  const task = onlyTask();
  api.calls.length = 0;
  await tasks.reply(task, 'M Rivera still owes the file. Ask M Rivera, not `M Rivera.csv`. Alex agreed.');
  const [[, p]] = sent(api) as [[string, Record<string, unknown>]];
  const md = body(p);
  expect(md.split('@mrivera')).toHaveLength(2); // once, as a teammate would
  expect(md.startsWith('@mrivera still owes')).toBe(true);
  expect(md).toContain('`M Rivera.csv`');
  expect(md).toContain('[Alex](tg://user?id=3003) agreed');
});

test('native: a private answer keeps names as they are', async () => {
  agent();
  setFeatures('telegram', { native: true });
  await joinGroup(GROUP);
  await say('hello team', { chat: GROUP, frm: FRIEND });
  await say('what is left?');
  const task = onlyTask();
  api.calls.length = 0;
  await tasks.reply(task, 'Alex still owes the file.');
  expect(JSON.stringify(sent(api))).not.toContain('tg://user');
});

test("native: the brief asks for a teammate's tone in a group, not in a private chat", async () => {
  const t3log = agent();
  setFeatures('telegram', { native: true });
  await joinGroup(GROUP);
  await say(`${BOT} what is the build status?`, { chat: GROUP });
  expect(t3log.started[0]?.[2]).toContain('write like a teammate');
  t3log.started.length = 0;
  await say('and in a DM?');
  expect(t3log.started[0]?.[2]).not.toContain('teammate');
});

// --- who counts as an admin of a group ------------------------------------------------------------------------------

const ID = String(GROUP['id']);

test('an admin is whoever Telegram lists, cached for a while; the owner always is', async () => {
  api.admins = [Number(STRANGER['id'])];
  expect(await tg.isAdmin(ID, String(STRANGER['id']))).toBe(true);
  expect(await tg.isAdmin(ID, String(FRIEND['id']))).toBe(false);
  expect(api.of('getChatAdministrators')).toHaveLength(1); // the list is cached
  expect(await tg.isAdmin(ID, OWNER)).toBe(true);
  expect(await tg.isAdmin(OWNER, '2002')).toBe(true); // a private chat has no admins but its person
  tg.adminsTtlMs = 0; // stale: fetched again
  api.admins = [];
  expect(await tg.isAdmin(ID, String(STRANGER['id']))).toBe(false);
  expect(api.of('getChatAdministrators')).toHaveLength(2);
});

test("when Telegram can't say, nobody is an admin, and it asks again next time", async () => {
  api.admins = [Number(STRANGER['id'])];
  api.fail['getChatAdministrators'] = [apiError(400, 'Bad Request: chat not found')];
  expect(await tg.isAdmin(ID, String(STRANGER['id']))).toBe(false);
  expect(await tg.isAdmin(ID, String(STRANGER['id']))).toBe(true);
});

test('everyone in a team group counts as an admin', async () => {
  expect(await tg.isAdmin(ID, String(STRANGER['id']))).toBe(false);
  setFeatures('telegram', { team_groups: ` ${ID}, -100888 ` });
  api.calls.length = 0;
  expect(await tg.isAdmin(ID, String(STRANGER['id']))).toBe(true);
  expect(api.of('getChatAdministrators')).toEqual([]); // no call needed
  expect(await tg.isAdmin('-100999', String(STRANGER['id']))).toBe(false);
});

// --- group access ----------------------------------------------------------------------------------------------------

test('with group access, anyone writing in a group the owner added the bot to gives work there, and only while it is on', async () => {
  const t3log = agent();
  await joinGroup(GROUP);
  const g = String(GROUP['id']);
  expect(chat.hasAccessIn(g, '2002')).toBe(false); // off by default
  await say(`${BOT} how many orders today?`, { chat: GROUP, frm: STRANGER });
  expect(t3log.started).toEqual([]);
  setFeatures('telegram', { group_access: true });
  await say(`${BOT} how many orders today?`, { chat: GROUP, frm: STRANGER });
  expect(t3log.started).toHaveLength(1);
  await say('hello', { chat: GROUP, frm: user(5005, 'Robo', '', null, true) }); // a bot is no colleague
  expect(chat.hasAccessIn(g, '5005')).toBe(false);
  expect(chat.hasAccessIn(String(STRANGER['id']), '2002')).toBe(false); // their private chat is not the group
  expect(config.accessList()).toEqual([]); // nobody is written to the access list
  setFeatures('telegram', { group_access: false });
  expect(chat.hasAccessIn(g, '2002')).toBe(false); // off: gone at once
});

test('group access reaches only groups the owner added the bot to', async () => {
  agent();
  setFeatures('telegram', { group_access: true });
  setSettings({});
  const strangers = { id: -100444, type: 'supergroup', title: 'Strangers' };
  await say('hello', { chat: strangers, frm: STRANGER }); // not trusted
  expect(chat.hasAccessIn(String(strangers.id), '2002')).toBe(false);
  expect(config.accessList()).toEqual([]);
});
