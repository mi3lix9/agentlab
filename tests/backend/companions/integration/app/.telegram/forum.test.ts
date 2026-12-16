// Forum topics as task threads in a Telegram group: each topic is one task, an ask in General opens a topic of its own,
// "@bot done" closes one, a renamed T3 chat renames its topic, a reply chain's root keeps its chain.
import {
  agent,
  agentSends,
  api,
  body,
  feed,
  fresh,
  joinGroup,
  say,
  setFeatures,
  sent,
  snapshot,
  topicOf,
  tg,
} from './harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { config } from '#tests/backend/support/companion/env.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { state, tasking as tasks } from '#backend/src/features/tasks/index.ts';
import { BOT_ID, apiError, group, message, user } from '@agentlab/platform/chat/telegram/fake';

beforeEach(async () => {
  await fresh();
  setFeatures('telegram', { group_topics: true }); // off by default: the owner's to turn on
});
afterEach(() => {
  mock.restore();
});

const BOT = '@companion_bot';
const FORUM = group(-100999, 'Jaicome', null, true);
const CID = String(FORUM['id']);

// A message written inside topic `tid`.
function inTopic(text: string, tid: number, extra: Record<string, unknown> = {}): Promise<number> {
  return say(text, { chat: FORUM, message_thread_id: tid, is_topic_message: true, ...extra });
}

test('each topic of a forum group is one task, and each topic is a thread of its own', async () => {
  const t3log = agent();
  await joinGroup(FORUM);
  await inTopic(`${BOT} check the orders`, 40);
  await inTopic(`${BOT} check the menu`, 41);
  await say(`${BOT} and the refunds?`, {
    chat: FORUM,
    message_thread_id: 40,
    is_topic_message: true,
    reply_to_message: { message_id: 7, from: user() },
  });
  expect(Object.keys(state.tasks).sort()).toEqual([`${CID}:40`, `${CID}:41`]);
  expect(t3log.started).toHaveLength(2);
  expect(t3log.sent[0]?.[1]).toContain('and the refunds?');
  expect(api.of('createForumTopic')).toEqual([]);
  // the thinking indicator of a group is a typing action: it goes to the topic of each task
  const toTopic = api.of('sendChatAction').map((p) => p['message_thread_id']);
  expect(toTopic).toContain(40);
  expect(toTopic).toContain(41);
});

test('an ask in General gets a topic of its own, named from the ask, where the task lives', async () => {
  const t3log = agent();
  await joinGroup(FORUM);
  await say('the kitchen screen is blank since 9', { chat: FORUM }); // said just before the ask
  const ask = await say(`${BOT} why are orders not reaching the kitchen?`, { chat: FORUM });
  const [made] = api.of('createForumTopic');
  expect(made?.['chat_id']).toBe(FORUM['id']);
  expect(String(made?.['name'])).toContain('why are orders not reaching');
  const topic = topicOf(api);
  expect(Object.keys(state.tasks)).toEqual([`${CID}:${topic}`]);
  expect(t3log.started[0]?.[2]).toContain('the kitchen screen is blank since 9');
  // the task talks inside its topic; General only gets a pointer to it, as a reply to the ask
  const inside = api.of('sendChatAction').filter((p) => p['message_thread_id'] === Number(topic));
  expect(inside.length).toBeGreaterThan(0);
  expect(api.of('sendChatAction').filter((p) => p['message_thread_id'] === undefined)).toEqual([]);
  const pointers = sent(api)
    .map(([, p]) => p)
    .filter((p) => p['message_thread_id'] === undefined);
  expect(pointers).toHaveLength(1);
  const pointer = pointers[0] ?? {};
  expect((pointer['reply_parameters'] as { message_id: number }).message_id).toBe(ask);
  expect(body(pointer)).toContain(`https://t.me/c/999/${topic}`);
  // a reply to that pointer continues the topic's task instead of opening another topic
  await feed(
    message(`${BOT} also check the refunds`, {
      chat: FORUM,
      reply_to_message: {
        message_id: api.lastId(FORUM['id']),
        from: user(BOT_ID, 'Companion', '', null, true),
      },
    }),
  );
  expect(api.of('createForumTopic')).toHaveLength(1);
  expect(t3log.started).toHaveLength(1);
  expect(t3log.sent[0]?.[1]).toContain('also check the refunds');
});

test('a second ask in General gets a second topic', async () => {
  agent();
  await joinGroup(FORUM);
  await say(`${BOT} first ask`, { chat: FORUM });
  await say(`${BOT} second ask`, { chat: FORUM });
  expect(api.of('createForumTopic')).toHaveLength(2);
  expect(Object.keys(state.tasks)).toHaveLength(2);
});

test('with the group_topics feature off, a forum group keeps its reply chains', async () => {
  agent();
  setFeatures('telegram', { group_topics: false });
  await joinGroup(FORUM);
  const ask = await say(`${BOT} what is the build status?`, { chat: FORUM });
  expect(api.of('createForumTopic')).toEqual([]);
  expect(Object.keys(state.tasks)).toEqual([`${CID}:${ask}`]);
});

test("the private-chat topics feature doesn't decide a forum group's topics", async () => {
  agent();
  await joinGroup(FORUM);
  setFeatures('telegram', { topics: false });
  await say(`${BOT} first ask`, { chat: FORUM });
  expect(api.of('createForumTopic')).toHaveLength(1);
  setFeatures('telegram', { topics: true, group_topics: false });
  await say(`${BOT} second ask`, { chat: FORUM });
  expect(api.of('createForumTopic')).toHaveLength(1); // no new topic: only group_topics decides
});

test('a group without topics keeps its reply chains', async () => {
  agent();
  const plain = group(-100888, 'Plain');
  await joinGroup(plain);
  const ask = await say(`${BOT} what is the build status?`, { chat: plain });
  expect(api.of('createForumTopic')).toEqual([]);
  expect(Object.keys(state.tasks)).toEqual([`-100888:${ask}`]);
});

test('without the right to manage topics, the ask becomes a reply chain, and the reason is logged', async () => {
  agent();
  const warn = spyOn(config.log, 'warn').mockImplementation(() => {});
  await joinGroup(FORUM);
  api.fail['createForumTopic'] = [apiError(400, 'Bad Request: not enough rights to create a topic')];
  const ask = await say(`${BOT} first ask`, { chat: FORUM });
  expect(Object.keys(state.tasks)).toEqual([`${CID}:${ask}`]);
  // no topic: the typing action has no thread, and the answer is a reply to the ask
  const typing = api.of('sendChatAction');
  expect(typing.length).toBeGreaterThan(0);
  for (const p of typing) expect(p['message_thread_id']).toBeUndefined();
  const task = state.tasks[`${CID}:${ask}`];
  if (!task) throw new Error('no task');
  await agentSends(task, [{ type: 'message', to: 'thread', text: 'It is green.' }]);
  spyOn(t3, 'snapshot').mockImplementation(snapshot('completed', 'It is green.'));
  await tasks.tick(task);
  const out = sent(api).map(([, p]) => p);
  expect(out.length).toBeGreaterThan(0);
  for (const p of out) {
    expect(p['message_thread_id']).toBeUndefined();
    expect((p['reply_parameters'] as { message_id: number }).message_id).toBe(ask);
  }
  expect(JSON.stringify(warn.mock.calls)).toContain('not enough rights');
});

test('"@bot done" in a topic closes the topic without a turn', async () => {
  const t3log = agent();
  await joinGroup(FORUM);
  await inTopic(`${BOT} check the orders`, 40);
  const mid = await inTopic(`${BOT} خلاص`, 40);
  expect(api.of('closeForumTopic')).toEqual([{ chat_id: FORUM['id'], message_thread_id: 40 }]);
  expect(t3log.started).toHaveLength(1);
  expect(t3log.sent).toEqual([]); // no turn for it
  expect(api.of('setMessageReaction').some((r) => r['message_id'] === mid)).toBe(true);
});

test('"done" without the mention, or from a stranger, closes nothing', async () => {
  agent();
  await joinGroup(FORUM);
  await inTopic(`${BOT} check the orders`, 40);
  await inTopic('done', 40);
  await inTopic(`${BOT} done`, 40, { frm: user(2002, 'Mallory') });
  expect(api.of('closeForumTopic')).toEqual([]);
});

test('a renamed T3 chat renames its topic, once', async () => {
  agent();
  await joinGroup(FORUM);
  await inTopic(`${BOT} check the queue`, 40);
  const task = state.tasks[`${CID}:40`];
  if (!task) throw new Error('no task');
  api.calls.length = 0;
  spyOn(t3, 'snapshot').mockImplementation(snapshot('', null, { running: true, title: 'Dead-letter queue audit' }));
  await tasks.tick(task);
  await tasks.tick(task);
  expect(api.of('editForumTopic')).toEqual([
    { chat_id: FORUM['id'], message_thread_id: 40, name: 'Dead-letter queue audit' },
  ]);
  expect(task.title).toBe('Dead-letter queue audit');
});

test('a renamed T3 chat renames its private-chat topic too; a reply chain has no name to change', async () => {
  agent();
  await say('check the queue');
  const dmTask = Object.values(state.tasks)[0];
  if (!dmTask) throw new Error('no task');
  const dmTopic = Number(topicOf(api));
  api.calls.length = 0;
  spyOn(t3, 'snapshot').mockImplementation(snapshot('', null, { running: true, title: 'Queue audit' }));
  await tasks.tick(dmTask);
  expect(api.of('editForumTopic')).toEqual([
    { chat_id: Number(dmTask.channel), message_thread_id: dmTopic, name: 'Queue audit' },
  ]);
  const plain = group(-100888, 'Plain');
  await joinGroup(plain);
  await say(`${BOT} check the queue`, { chat: plain });
  const chain = state.tasks[Object.keys(state.tasks).find((k) => k.startsWith('-100888:')) ?? ''];
  if (!chain) throw new Error('no chain task');
  api.calls.length = 0;
  await tasks.tick(chain);
  expect(api.of('editForumTopic')).toEqual([]);
});

test("a reply to a reply chain's root (a posted report) stays in that chain, not in a new topic", async () => {
  const t3log = agent();
  await joinGroup(FORUM);
  const [root] = await tg.startThread(CID, 'Daily errors', '3 fixed');
  await feed(
    message(`${BOT} why 3?`, {
      chat: FORUM,
      reply_to_message: { message_id: Number(root), from: user(BOT_ID, 'Companion', '', null, true) },
    }),
  );
  expect(api.of('createForumTopic')).toEqual([]);
  expect(Object.keys(state.tasks)).toEqual([`${CID}:${root}`]);
  expect(t3log.started).toHaveLength(1);
});
