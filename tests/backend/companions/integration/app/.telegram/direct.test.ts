// Group direct (config.FEATURES group_direct): a colleague's ask in a group is answered in the group, nothing is copied
// into the owner's private chat, only approvals reach the owner, and only the group's admins can give it work there.
import {
  GROUP,
  OWNER,
  agent,
  agentSends,
  api,
  body,
  fresh,
  got,
  joinGroup,
  say,
  sent,
  setFeatures,
  tg,
} from './harness.ts';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import * as cases from '#backend/src/features/cases/utils/cases.ts';
import * as mirror from '#backend/src/features/cases/utils/mirror.ts';
import { machine, state, type Task } from '#backend/src/features/tasks/index.ts';
import { user } from '@agentlab/platform/chat/telegram/fake';

beforeEach(fresh);
afterEach(() => {
  mock.restore();
});

const STRANGER = user(2002, 'Mallory');
const FRIEND = user(3003, 'Alex');
const BOT = '@companion_bot';

function onlyTask(): Task {
  const all = Object.values(state.tasks);
  expect(all).toHaveLength(1);
  return all[0] as Task;
}

// Every call that went to the owner's private chat.
function toOwner(): [string, Record<string, unknown>][] {
  return api.calls.filter(([, p]) => p['chat_id'] === Number(OWNER)).map(([m, p]) => [m, p]);
}

test("an admin's group ask stays in the group: no case and nothing in the owner's chat", async () => {
  const t3log = agent();
  setFeatures('telegram', { group_access: true, group_direct: true });
  api.admins = [Number(STRANGER['id'])];
  await joinGroup(GROUP);
  api.calls.length = 0;
  await say(`${BOT} show me the orders table schema`, { chat: GROUP, frm: STRANGER });
  const task = onlyTask();
  expect(task.case).toBeUndefined(); // no copy, no private thread in the owner's chat
  expect(toOwner().filter(([m]) => m.startsWith('send') || m === 'createForumTopic')).toEqual([]);
  expect(t3log.started).toHaveLength(1);
  expect(machine.finalGoesTo(task)).toBe('thread');
});

test('with group direct a non-admin gets a polite no and no turn, for a new ask or in an admin task', async () => {
  const t3log = agent();
  setFeatures('telegram', { group_access: true, group_direct: true });
  await joinGroup(GROUP);
  await say(`${BOT} show me the orders table schema`, { chat: GROUP, frm: STRANGER });
  expect(Object.values(state.tasks)).toEqual([]);
  expect(t3log.started).toEqual([]);
  const no = sent(api, GROUP['id']).filter(([, p]) => body(p).includes("only this group's admins"));
  expect(no).toHaveLength(1);
  // in a thread an admin started, their tag doesn't reach the agent either
  api.admins = [Number(FRIEND['id'])];
  tg.adminsTtlMs = 0;
  const root = await say(`${BOT} how many orders today?`, { chat: GROUP, frm: FRIEND });
  const task = onlyTask();
  const before = t3log.sent.length;
  await say(`${BOT} and the code?`, { chat: GROUP, frm: STRANGER, reply_to_message: { message_id: root } });
  expect(t3log.sent).toHaveLength(before);
  expect(onlyTask()).toBe(task);
});

test('without group direct the colleague has a case in the owner chat, as before', async () => {
  const t3log = agent();
  setFeatures('telegram', { group_access: true });
  await joinGroup(GROUP);
  await say(`${BOT} how many orders today?`, { chat: GROUP, frm: STRANGER });
  expect(onlyTask().case).toBeDefined();
  expect(t3log.started[0]?.[2]).not.toContain('not an admin');
  expect(toOwner().some(([m]) => m === 'createForumTopic')).toBe(true);
});

test('only an approval reaches the owner, in their private chat', async () => {
  agent();
  setFeatures('telegram', { group_access: true, group_direct: true });
  api.admins = [Number(STRANGER['id'])];
  await joinGroup(GROUP);
  await say(`${BOT} drop the staging table`, { chat: GROUP, frm: STRANGER });
  const task = onlyTask();
  api.calls.length = 0;
  await agentSends(task, [{ type: 'approval', action: 'Drop the staging table', details: 'orders_staging' }]);
  const cards = sent(api).filter(([, p]) => body(p).includes('Approve?'));
  expect(cards).toHaveLength(1);
  expect(cards[0]?.[1]['chat_id']).toBe(Number(OWNER)); // the owner's chat, not the group
  expect(sent(api, GROUP['id']).filter(([, p]) => body(p).includes('Approve?'))).toEqual([]);
});

test('a case opened before the switch stops copying the group into the owner chat', async () => {
  agent();
  setFeatures('telegram', { group_access: true });
  await joinGroup(GROUP);
  await say(`${BOT} look at the chart of accounts`, { chat: GROUP, frm: STRANGER });
  const task = onlyTask();
  expect(task.case).toBeDefined();
  expect(mirror.follows(task)).toBe(true); // before group direct: the owner's chat gets a live copy
  setFeatures('telegram', { group_direct: true });
  expect(mirror.follows(task)).toBe(false);
  api.calls.length = 0;
  await say('and the tax lines too', { chat: GROUP, frm: STRANGER });
  await mirror.sync(task);
  expect(toOwner().filter(([, p]) => JSON.stringify(p).includes('tax lines'))).toEqual([]);
});

// --- the owner's own thread for each group conversation --------------------------------------------------------------

// Every topic the bot made in the owner's private chat, and what went into each.
function ownerTopics(): string[] {
  return api
    .of('createForumTopic')
    .filter((p) => p['chat_id'] === Number(OWNER))
    .map((p) => String(p['name']));
}

test("the agent's notes to the owner about a group conversation go to a thread of its own in their private chat", async () => {
  agent();
  setFeatures('telegram', { group_access: true, group_direct: true });
  api.admins = [Number(STRANGER['id'])];
  await joinGroup(GROUP);
  await say(`${BOT} how many orders today?`, { chat: GROUP, frm: STRANGER });
  const task = onlyTask();
  api.calls.length = 0;
  await agentSends(task, [{ type: 'message', to: 'owner', text: 'The details.' }]);
  await agentSends(task, [{ type: 'message', to: 'owner', text: 'More details.' }]);
  expect(ownerTopics()).toHaveLength(1); // one per conversation, reused
  expect(ownerTopics()[0]).toContain('how many orders today');
  const toOwner = sent(api, Number(OWNER));
  const thread = got(task.owner_dm, 'owner_dm');
  expect(thread).toBeTruthy();
  expect(toOwner.map(([, p]) => String(p['message_thread_id']))).toEqual([thread, thread, thread]); // head + two notes
  const text = toOwner.map(([, p]) => body(p)).join('\n');
  expect(text).toContain('The details.');
  expect(text).toContain('More details.');
  expect(text).toContain('in Team'); // the head says which group it is about
  expect(sent(api, GROUP['id'])).toEqual([]); // the group is untouched
  // another conversation gets a thread of its own
  await say(`${BOT} and the refunds?`, { chat: GROUP, frm: STRANGER });
  const other = Object.values(state.tasks).find((t) => t !== task) as Task;
  await agentSends(other, [{ type: 'message', to: 'owner', text: 'Other.' }]);
  expect(other.owner_dm).toBeTruthy();
  expect(other.owner_dm).not.toBe(got(task.owner_dm, 'owner_dm'));
  expect(ownerTopics()).toHaveLength(2);
});

test("the owner's own ask in a group is told about in its own thread in their private chat too", async () => {
  agent();
  await joinGroup(GROUP);
  await say(`${BOT} check the deploy`, { chat: GROUP });
  const task = onlyTask();
  api.calls.length = 0;
  await agentSends(task, [{ type: 'message', to: 'owner', text: 'Only for you.' }]);
  expect(ownerTopics()).toHaveLength(1);
  expect(
    sent(api, Number(OWNER))
      .map(([, p]) => body(p))
      .join('\n'),
  ).toContain('Only for you.');
  expect(sent(api, GROUP['id'])).toEqual([]);
});

test("an approval for a group ask is asked in that conversation's thread in the owner chat", async () => {
  agent();
  setFeatures('telegram', { group_access: true, group_direct: true });
  api.admins = [Number(STRANGER['id'])];
  await joinGroup(GROUP);
  await say(`${BOT} drop the staging table`, { chat: GROUP, frm: STRANGER });
  const task = onlyTask();
  api.calls.length = 0;
  await agentSends(task, [{ type: 'approval', action: 'Drop the staging table', details: 'orders_staging' }]);
  const [[, card]] = sent(api, Number(OWNER)).filter(([, p]) => body(p).includes('Approve?')) as [
    [string, Record<string, unknown>],
  ];
  expect(task.owner_dm).toBeTruthy();
  expect(String(card['message_thread_id'])).toBe(got(task.owner_dm, 'owner_dm'));
});

test("a poll's close button for the owner's group ask goes to that conversation's thread in their private chat", async () => {
  agent();
  await joinGroup(GROUP);
  await say(`${BOT} ask the team where to eat`, { chat: GROUP });
  const task = onlyTask();
  const closes = new Date(Date.now() + 86400_000).toISOString();
  api.calls.length = 0;
  await agentSends(task, [
    { type: 'message', to: '#Team', poll: { question: 'Where to eat?', options: ['Thai', 'Pizza'], closes } },
  ]);
  const close = sent(api, Number(OWNER)).find(([, p]) => JSON.stringify(p).includes('poll_close'));
  expect(close).toBeDefined();
  expect(task.owner_dm).toBeTruthy();
  expect(String(close?.[1]['message_thread_id'])).toBe(got(task.owner_dm, 'owner_dm'));
});

test('a note about a group conversation that is the first thing the owner hears goes to its thread, not the bare chat', async () => {
  agent();
  setFeatures('telegram', { group_access: true, group_direct: true });
  api.admins = [Number(STRANGER['id'])];
  await joinGroup(GROUP);
  await say(`${BOT} how many orders today?`, { chat: GROUP, frm: STRANGER });
  const task = onlyTask();
  expect(task.owner_dm).toBeUndefined();
  api.calls.length = 0;
  await cases.note(task, 'Heads up.');
  expect(task.owner_dm).toBeTruthy();
  const note = sent(api, Number(OWNER)).find(([, p]) => body(p).includes('Heads up.'));
  expect(String(note?.[1]['message_thread_id'])).toBe(got(task.owner_dm, 'owner_dm'));
});
