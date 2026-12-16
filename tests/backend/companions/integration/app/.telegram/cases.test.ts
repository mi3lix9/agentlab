// Cases and the mirror on Telegram: a colleague given access writes to the bot (privately or in a group); the owner
// follows it in two topics of their own chat (the copy and a private one), and the copy keeps in line with the thread.
import {
  GROUP,
  OWNER,
  agent,
  agentSends,
  api,
  body,
  feed,
  fresh,
  got,
  joinGroup,
  say,
  sent,
  setSettings,
  tg,
} from './harness.ts';
import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { chat } from '#backend/src/features/channels/index.ts';
import { LIMITS } from '@agentlab/platform/chat/telegram/transport';
import { NAME } from '#tests/backend/support/companion/env.ts';
import * as mirror from '#backend/src/features/cases/utils/mirror.ts';
import { ledger, machine, state, type Task } from '#backend/src/features/tasks/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { apiError, edited, message, priv, user } from '@agentlab/platform/chat/telegram/fake';

const ALEX = user(3003, 'Alex');
const BOT = '@companion_bot';

let t3log: ReturnType<typeof agent>;

beforeEach(async () => {
  await fresh();
  t3log = agent();
  setSettings({ mode: 'tag', access: ['3003'] });
  spyOn(t3, 'triage').mockResolvedValue({ ok: true, text: 'It is checking.', error: '' });
});
afterEach(() => {
  setSystemTime();
  mock.restore();
});

// An edit is copied once it has held for mirror.EDIT_SETTLE_MS: let that time pass and sync.
async function settled(task: Task): Promise<void> {
  setSystemTime(new Date(Date.now() + mirror.EDIT_SETTLE_MS + SECOND_MS));
  await mirror.sync(task);
}

function onlyTask(): Task {
  const all = Object.values(state.tasks);
  expect(all).toHaveLength(1);
  return got(all[0], 'task');
}

// [chat, name, id] of the topics the bot created, in order (the fake numbers them from 9000).
function topics(): [unknown, unknown, number][] {
  return api.of('createForumTopic').map((p, i) => [p['chat_id'], p['name'], 9000 + i]);
}

// The bodies of what the bot sent into one topic, in order.
function inThread(chatId: number, thread: number): string[] {
  return sent(api, chatId)
    .filter(([, p]) => p['message_thread_id'] === thread)
    .map(([, p]) => body(p));
}

// What the copy topic shows of the thread: the bodies the mirror sent there (the case's head left out).
function copies(task: Task): string[] {
  const c = task.case?.copy;
  if (!c) throw new Error('no copy topic');
  return inThread(Number(c.ch), Number(c.ts)).filter((b) => b.includes('  ·  '));
}

function copyState(task: Task, mid: string): string | undefined {
  return task.mirror?.copies[mid]?.state;
}

test("a colleague writing privately opens a case of two topics in the owner's chat", async () => {
  await say('Hi, how many trees offset 1 MW?', { chat: priv(3003), frm: ALEX, mid: 60 });
  const task = onlyTask();
  expect(machine.party(task)).toEqual({ kind: 'colleague', user: '3003' });
  // their own chat gets the task's topic, the owner's chat the case's two: the copy and the private one
  const made = topics();
  const [theirs, mineCopy, minePrivate] = [got(made[0]), got(made[1]), got(made[2])];
  expect(theirs[0]).toBe(3003);
  expect(mineCopy.slice(0, 2)).toEqual([1001, '📋 Alex']);
  expect(minePrivate.slice(0, 2)).toEqual([1001, '🔒 Alex']);
  expect([task.thread_ts, task.channel]).toEqual([String(theirs[2]), '3003']);
  const c = task.case;
  expect([c?.copy?.ch, c?.copy?.ts]).toEqual([OWNER, String(mineCopy[2])]);
  expect([c?.private.ch, c?.private.ts]).toEqual([OWNER, String(minePrivate[2])]);
  expect(machine.split(task)).toBe(true);
  expect(t3log.started[0]?.[2]).toContain('trees offset');
  // the copy topic: its head, then the colleague's message as it was, who wrote it and where
  const lines = copies(task).filter((b) => b.includes('trees offset'));
  expect(lines).toHaveLength(1);
  expect(lines[0]?.startsWith(`**Alex**  ·  DM with ${NAME}`)).toBe(true);
  expect(lines[0]).toContain('> Hi, how many trees offset 1 MW?');
  expect(copyState(task, '60')).toBe('copied');
});

test("with colleagues' DMs private, a colleague's DM opens no case and nothing reaches the owner's chat", async () => {
  setSettings({ mode: 'tag', access: ['3003'], colleague_dms_private: true });
  await say('Hi, how many trees offset 1 MW?', { chat: priv(3003), frm: ALEX, mid: 60 });
  const task = onlyTask();
  expect(machine.party(task)).toEqual({ kind: 'colleague', user: '3003' });
  expect(task.case).toBeUndefined();
  expect(mirror.follows(task)).toBe(false);
  expect(topics().filter(([ch]) => ch === Number(OWNER))).toEqual([]);
  expect(sent(api, Number(OWNER))).toEqual([]);
  expect(t3log.started[0]?.[2]).toContain('asked this in a direct message to you');
  // a follow-up in the same thread opens no case late either
  await feed(
    message('and per year?', { chat: priv(3003), frm: ALEX, mid: 61, message_thread_id: Number(task.thread_ts) }),
  );
  expect(onlyTask().case).toBeUndefined();
  expect(sent(api, Number(OWNER))).toEqual([]);
});

test("with colleagues' DMs private, an approval still reaches the owner", async () => {
  setSettings({ mode: 'tag', access: ['3003'], colleague_dms_private: true });
  await say('drop the staging table', { chat: priv(3003), frm: ALEX, mid: 60 });
  const task = onlyTask();
  api.calls.length = 0;
  await agentSends(task, [{ type: 'approval', action: 'Drop the staging table', details: 'orders_staging' }]);
  const cards = sent(api).filter(([, p]) => body(p).includes('Approve?'));
  expect(cards).toHaveLength(1);
  expect(cards[0]?.[1]['chat_id']).toBe(Number(OWNER));
});

test('what is said in the thread afterwards is copied in order and edits follow', async () => {
  await say('Hi, how many trees offset 1 MW?', { chat: priv(3003), frm: ALEX, mid: 60 });
  const task = onlyTask();
  const topic = Number(task.thread_ts);
  api.calls.length = 0;
  await feed(message('and per year?', { chat: priv(3003), frm: ALEX, mid: 61, message_thread_id: topic }));
  await agentSends(task, [{ type: 'message', to: 'colleague', text: 'About 3,000 trees a year.' }]);
  const seen = copies(task);
  expect(seen.map((b) => ['per year', '3,000'].find((w) => b.includes(w)))).toEqual(['per year', '3,000']);
  expect(seen[0]).toStartWith('**Alex**');
  expect(seen[1]).toStartWith(`**${NAME}**`);
  expect(new Set(Object.values(task.mirror?.copies ?? {}).map((c) => c.state))).toEqual(new Set(['copied'])); // its own lines too
  // the colleague edits their message: its copy is changed in place and marked edited
  api.calls.length = 0;
  await feed(edited(61, 'and per month?', { chat: priv(3003), frm: ALEX, message_thread_id: topic }));
  await settled(task);
  const edits = api.of('editMessageText').filter((p) => body(p).includes('per month'));
  expect(edits).toHaveLength(1);
  expect(edits[0]?.['chat_id']).toBe(Number(OWNER));
  expect(body(edits[0] ?? {})).toContain('_edited_');
  expect(body(edits[0] ?? {})).toContain('> and per month?');
  expect(copyState(task, '61')).toBe('edited');
  // a sync with nothing new changes nothing
  api.calls.length = 0;
  await mirror.sync(task);
  expect(api.calls.filter(([m]) => m.startsWith('send') || m.startsWith('edit'))).toEqual([]);
});

test('a copy Telegram says is gone is posted again once', async () => {
  await say('Hi, how many trees offset 1 MW?', { chat: priv(3003), frm: ALEX, mid: 60 });
  const task = onlyTask();
  const topic = Number(task.thread_ts);
  await feed(message('and per year?', { chat: priv(3003), frm: ALEX, mid: 61, message_thread_id: topic }));
  api.calls.length = 0;
  api.fail['editMessageText'] = [apiError(400, 'Bad Request: message to edit not found')];
  await feed(edited(61, 'and per month?', { chat: priv(3003), frm: ALEX, message_thread_id: topic }));
  await settled(task);
  expect(copies(task).filter((b) => b.includes('per month'))).toHaveLength(1); // posted again, as the copy was gone
  expect(copyState(task, '61')).toBe('edited');
  expect(chat.gone(OWNER, 'Bad Request: message to edit not found')).toBe(true);
  expect(chat.gone(OWNER, 'Too Many Requests')).toBe(false);
});

test('the owner talking in the private topic is not sent to the colleague', async () => {
  await say('Please summarise the invoices', { chat: priv(3003), frm: ALEX, mid: 60 });
  const task = onlyTask();
  const privateTopic = Number(task.case?.private.ts);
  machine.endTurn(task, 'answered'); // while a turn runs, the owner's words queue
  api.calls.length = 0;
  await say('be careful with this one', { message_thread_id: privateTopic });
  expect(sent(api, 3003)).toEqual([]); // nothing reached the colleague
  expect(copies(task).some((b) => b.includes('be careful'))).toBe(false); // nor the copy of their thread
  expect(ledger.items(task).some((i) => (i.text ?? '').includes('be careful'))).toBe(true); // the agent got it
  expect(machine.running(task)).toBe(true);
  expect(t3log.sent.at(-1)?.[1]).toContain('be careful');
});

test('a colleague tagging the bot in a group is a case with a reply chain in the group', async () => {
  await joinGroup(GROUP);
  const mid = await say(`${BOT} what is the build status?`, { chat: GROUP, frm: ALEX, mid: 700 });
  const task = onlyTask();
  expect([task.channel, task.thread_ts]).toEqual([String(GROUP['id']), String(mid)]);
  // the colleague's side is a reply chain in the group; the owner's two topics are in their own chat
  expect(topics().map((t) => t.slice(0, 2))).toEqual([
    [1001, '📋 Alex'],
    [1001, '🔒 Alex'],
  ]);
  expect(task.case?.copy?.ch).toBe(OWNER);
  const lines = copies(task).filter((b) => b.includes('build status'));
  expect(lines).toHaveLength(1);
  expect(lines[0]?.startsWith('**Alex**')).toBe(true);
  expect(lines[0]).toContain('Team'); // where: the group's name
  // their follow-up in the chain reaches the copy
  api.calls.length = 0;
  await feed(
    message(`${BOT} and the deploy?`, { chat: GROUP, frm: ALEX, mid: 701, reply_to_message: { message_id: mid } }),
  );
  expect(copies(task).some((b) => b.includes('and the deploy?'))).toBe(true);
});

test('the copy of a thread the bot cannot read back is skipped, not deleted', async () => {
  await say('Hi there', { chat: priv(3003), frm: ALEX, mid: 60 });
  const task = onlyTask();
  tg.logs.clear(); // the log lost the thread: nothing to compare with, so no copy is called deleted
  await mirror.sync(task);
  expect(Object.values(task.mirror?.copies ?? {}).every((c) => c.state === 'copied')).toBe(true);
});

test("a busy group does not push a live case's root out of the log nor make its copy deleted", async () => {
  await joinGroup(GROUP);
  const mid = await say(`${BOT} what is the build status?`, { chat: GROUP, frm: ALEX, mid: 700 });
  const task = onlyTask();
  const omar = user(4004, 'Omar');
  for (let i = 0; i < LIMITS.logPerThread + 50; i++) {
    await feed(message(`lunch ${i}?`, { chat: GROUP, frm: omar, mid: 1000 + i })); // chatter in the group's top level
  }
  expect(chat.knowsDeletions(String(GROUP['id']))).toBe(false);
  await mirror.sync(task);
  expect(copyState(task, String(mid))).toBe('copied');
  const thread = (await tg.replies(String(GROUP['id']), String(mid))) ?? [];
  expect(thread.map((m) => m.ts)).toContain(String(mid)); // the root was never evicted
});

test('the head of a case topic is edited where it was posted', async () => {
  await say('Hi there', { chat: priv(3003), frm: ALEX, mid: 60 });
  const task = onlyTask();
  const c = task.case;
  if (!c?.private || !c.copy) throw new Error('no case topics');
  // the case's heads were posted into topics: an edit of "the thread" (the topic id) must hit the head message
  api.calls.length = 0;
  expect(await chat.update(c.private.ch, c.private.ts, 'new head')).toBeTruthy();
  const edits = api.of('editMessageText');
  expect(edits).toHaveLength(1);
  expect([Number(c.private.ts), Number(c.copy.ts)]).not.toContain(edits[0]?.['message_id']);
  expect(body(edits[0] ?? {})).toContain('new head');
});
