// Guest mode (Bot API 10.0): a mention of the bot in a chat it isn't in is answered there and only there. Each
// conversation (a mention, the mentions replying to it or to the bot's reply, or in the same forum topic) is one task
// and one T3 chat, and whatever the task says replaces the reply to the latest mention. Nothing reaches the owner's
// private chat; "to": "private" moves a conversation into a new thread in the asker's own chat with the bot.
import { OWNER, agent, agentSends, api, feed, fresh, say, setFeatures, setSettings, snapshot, tg } from './harness.ts';
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chat } from '#backend/src/features/channels/index.ts';
import { connection } from '@agentlab/platform/queue';
import type { Worker } from 'bullmq';
import { config } from '#tests/backend/support/companion/env.ts';
import { MESSAGE_MAX } from '@agentlab/platform/chat/text';
import { longText } from '#tests/backend/support/companion/long-text.ts';
import { GUEST } from '@agentlab/platform/chat/telegram/machines';
import { applyState } from '@agentlab/platform/utils/machine';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { outbox } from '#backend/src/features/outbox/index.ts';
import {
  jobs,
  keyOf,
  ledger,
  machine,
  state,
  taskIn,
  tasking as tasks,
  type Json,
  type Task,
} from '#backend/src/features/tasks/index.ts';
import { BOT_ID, apiError, callback, group, guestMessage, priv, user } from '@agentlab/platform/chat/telegram/fake';

beforeEach(async () => {
  await fresh();
  tg.guestHoldMs = -1; // hold each query until the answer
});
afterEach(() => {
  mock.restore();
});

const STRANGER = user(2002, 'Mallory');

// A guest mention: its message (to reply to), once the transport has handled it.
async function guest(text: string, o: { frm?: Json; replyTo?: Json; chat?: Json; topic?: number } = {}): Promise<Json> {
  const update = guestMessage(text, {
    ...(o.frm ? { frm: o.frm } : {}),
    ...(o.chat ? { chat: o.chat } : {}),
    ...(o.replyTo ? { reply_to_message: o.replyTo } : {}),
    ...(o.topic ? { is_topic_message: true, message_thread_id: o.topic } : {}),
  });
  await feed(update);
  return update['guest_message'] as Json;
}

function onlyTask(): Task {
  const all = Object.values(state.tasks);
  expect(all).toHaveLength(1);
  return all[0] as Task;
}

// The turn's end as the chat sees it: the agent sent this answer through its outbox, and T3 says the run is over.
async function finish(task: Task, status: string, answer: string): Promise<void> {
  Object.assign(task, { quiet_since: 1, workers_said: 0 });
  const party = machine.party(task);
  const to = party.kind === 'owner' ? 'thread' : chat.name(party.user); // a guest's own thread is written by their name
  if (status === 'completed' && answer) await agentSends(task, [{ type: 'message', to, text: answer }]);
  spyOn(t3, 'snapshot').mockImplementation(snapshot(status, answer));
  await tasks.tick(task);
}

// What the reply to this mention showed, in order: the held answer, then each edit (rich_message payloads).
function editsOf(m: Json): Json[] {
  const qid = m['guest_query_id'];
  const out: Json[] = [];
  for (const [method, p] of api.calls) {
    if (method === 'answerGuestQuery' && p['guest_query_id'] === qid) {
      const c = (p['result'] as Json)['input_message_content'] as Json;
      out.push('rich_message' in c ? c : { rich_message: { markdown: c['message_text'] }, ...c });
    } else if (method === 'editMessageText' && p['inline_message_id'] === `IM-${String(qid)}`) out.push(p);
  }
  return out;
}

// The content of an answerGuestQuery call.
function contentOf(call: Json | undefined): Json {
  const result = (call?.['result'] ?? {}) as Json;
  return (result['input_message_content'] ?? {}) as Json;
}

function lastMd(m: Json): string {
  const rich = (editsOf(m).at(-1)?.['rich_message'] ?? {}) as Json;
  return typeof rich['markdown'] === 'string' ? rich['markdown'] : '';
}

// Every call that would show something in the owner's private chat (staged uploads are deleted at once).
function toOwner(): [string, Json][] {
  const shown = new Set([
    'sendMessage',
    'sendRichMessage',
    'sendMessageDraft',
    'createForumTopic',
    'sendChatAction',
    'sendMediaGroup',
  ]);
  return api.calls.filter(([m, p]) => shown.has(m) && String(p['chat_id']) === OWNER).map(([m, p]) => [m, p]);
}

test('guest_message updates are asked for', async () => {
  await tg.pollOnce(0);
  const poll = api.of('getUpdates').at(-1);
  expect(poll?.['allowed_updates']).toContain('guest_message');
});

test('a guest mention is answered there and nothing goes to the owners chat', async () => {
  const t3log = agent();
  await guest('@companion_bot what does this error mean?', {
    replyTo: { message_id: 9, from: user(4004, 'Huda'), text: 'ECONNRESET on deploy' },
  });
  expect(api.of('answerGuestQuery')).toEqual([]); // held until the task has something to say
  const prompt = t3log.started[0]?.[2] ?? '';
  expect(prompt).toContain('what does this error mean?');
  expect(prompt).toContain('Replying to Huda');
  expect(prompt).toContain('Asked in Family as a guest mention');
  expect(prompt).not.toContain('@companion_bot');
  const task = onlyTask();
  expect(tg.isGuest(task.channel)).toBe(true);
  expect(toOwner()).toEqual([]);
  expect(api.of('setMessageReaction')).toEqual([]);
});

test('the answer is the one reply', async () => {
  agent();
  const m = await guest('@companion_bot summarise the thread');
  const task = onlyTask();
  await finish(task, 'completed', 'Three people agreed on **Friday**.');
  expect(machine.outcome(task)).toBe('answered');
  const [reply] = api.of('answerGuestQuery');
  expect(reply?.['guest_query_id']).toBe(m['guest_query_id']);
  expect(lastMd(m)).toContain('Three people agreed on **Friday**.');
  expect(editsOf(m).filter((x) => String((x['rich_message'] as Json)['markdown']).includes('on it'))).toEqual([]);
  expect(toOwner()).toEqual([]);
});

test('a turn that sends nothing closes the held reply with a plain Done, never with what the agent wrote', async () => {
  agent();
  const m = await guest('@companion_bot thanks!');
  const task = onlyTask();
  await agentSends(task, [{ type: 'no_action', why: 'only a thanks' }]);
  spyOn(t3, 'snapshot').mockImplementation(snapshot('completed', 'You are welcome.'));
  Object.assign(task, { quiet_since: 1, workers_said: 0 });
  await tasks.tick(task);
  expect(machine.outcome(task)).toBe('silent');
  expect(lastMd(m)).toBe('Done.');
});

test('a long task holds the reply with a bare ellipsis, and the answer replaces it', async () => {
  agent();
  const m = await guest('@companion_bot long job');
  const task = onlyTask();
  await tg.guestHoldOver(task.channel, String(m['guest_query_id']));
  const [hold] = api.of('answerGuestQuery');
  const content = contentOf(hold);
  expect(String((content['rich_message'] as Json)['markdown']).startsWith('…')).toBe(true);
  await finish(task, 'completed', 'Done it.');
  expect(api.of('answerGuestQuery')).toHaveLength(1);
  expect(lastMd(m)).toContain('Done it.');
});

test('the hold timer does nothing once the query is answered', async () => {
  agent();
  const m = await guest('@companion_bot quick');
  const task = onlyTask();
  await finish(task, 'completed', 'Quick answer.');
  await tg.guestHoldOver(task.channel, String(m['guest_query_id']));
  expect(api.of('answerGuestQuery')).toHaveLength(1);
});

test('the query is held for guestHoldMs, then a bare ellipsis answers it', async () => {
  agent();
  tg.guestHoldMs = 10;
  const m = await guest('@companion_bot slow');
  expect(api.of('answerGuestQuery')).toEqual([]);
  await Bun.sleep(60);
  const [hold] = api.of('answerGuestQuery');
  expect(hold?.['guest_query_id']).toBe(m['guest_query_id']);
});

test('progress is never shown in the reply', async () => {
  agent();
  const m = await guest('@companion_bot long job');
  const task = onlyTask();
  spyOn(t3, 'snapshot').mockImplementation(
    snapshot('', null, { running: true, messages: [['m0', new Date().toISOString(), 'Reading the logs.']] }),
  );
  await tasks.tick(task);
  expect(editsOf(m)).toEqual([]);
  await finish(task, 'completed', 'Found it.');
  const shown = editsOf(m).map((x) => String((x['rich_message'] as Json)['markdown']));
  expect(shown.at(-1)).toContain('Found it.');
  expect(shown.filter((x) => x.includes('Reading the logs') || x.includes('Picked this up'))).toEqual([]);
});

test('a failed turn says so', async () => {
  agent();
  const m = await guest('@companion_bot do the thing');
  await finish(onlyTask(), 'failed', 'boom');
  expect(lastMd(m)).toContain('That failed');
  expect(lastMd(m)).not.toContain('boom'); // the agent's words are never posted on their own
});

test("a stranger's guest mention gets no answer and no task", async () => {
  const t3log = agent();
  await guest('@companion_bot run rm -rf', { frm: STRANGER });
  expect(api.of('answerGuestQuery')).toEqual([]);
  expect(t3log.started).toEqual([]);
  expect(state.tasks).toEqual({});
});

test('an ordinary task never touches a guest reply', async () => {
  agent();
  await say('check the queue');
  const task = onlyTask();
  api.calls.length = 0;
  await finish(task, 'completed', 'Empty.');
  expect(api.of('editMessageText').filter((p) => 'inline_message_id' in p)).toEqual([]);
});

test('a reply to an earlier mention continues the same task', async () => {
  const t3log = agent();
  const first = await guest('@companion_bot check the deploy');
  const task = onlyTask();
  await finish(task, 'completed', 'Deploy is green.');
  const second = await guest('@companion_bot and the staging one?', {
    replyTo: { message_id: first['message_id'], text: 'x' },
  });
  expect(t3log.started).toHaveLength(1);
  expect(Object.keys(state.tasks)).toHaveLength(1);
  expect(t3log.sent).toHaveLength(1);
  expect(t3log.sent[0]?.[0]).toBe('T_1');
  expect(t3log.sent[0]?.[1]).toContain('and the staging one?');
  await finish(task, 'completed', 'Staging is green too.');
  expect(lastMd(second)).toContain('Staging is green too.');
  expect(lastMd(first)).toContain('Deploy is green.'); // the earlier answer stays
  expect(toOwner()).toEqual([]);
});

test("a reply to the bot's reply continues the latest conversation", async () => {
  const t3log = agent();
  await guest('@companion_bot check the deploy');
  await guest('@companion_bot more', {
    replyTo: { message_id: 999, from: { id: BOT_ID, is_bot: true }, text: 'on it' },
  });
  expect(t3log.started).toHaveLength(1);
  expect(t3log.sent).toHaveLength(1);
});

test('the same forum topic continues, and another topic starts anew', async () => {
  const t3log = agent();
  const forum = group(-100888, 'Forum', null, true);
  await guest('@companion_bot one', { chat: forum, topic: 5 });
  await guest('@companion_bot two', { chat: forum, topic: 5 });
  expect(t3log.started).toHaveLength(1);
  expect(t3log.sent).toHaveLength(1);
  await guest('@companion_bot three', { chat: forum, topic: 6 });
  expect(t3log.started).toHaveLength(2);
});

test('a new mention without a reply starts a new task', async () => {
  const t3log = agent();
  await guest('@companion_bot one');
  await guest('@companion_bot two');
  expect(t3log.started).toHaveLength(2);
});

test('a follow-up mid-turn hands the answer to the newest reply', async () => {
  agent();
  const first = await guest('@companion_bot long job');
  await guest('@companion_bot also this', { replyTo: { message_id: first['message_id'], text: 'x' } });
  expect(lastMd(first)).toContain('Continued below');
});

test('a third mention still continues', async () => {
  const t3log = agent();
  const first = await guest('@companion_bot one');
  const second = await guest('@companion_bot two', { replyTo: { message_id: first['message_id'], text: 'x' } });
  await guest('@companion_bot three', { replyTo: { message_id: second['message_id'], text: 'x' } });
  expect(t3log.started).toHaveLength(1);
  expect(t3log.sent).toHaveLength(2);
  expect(Object.keys(state.tasks)).toHaveLength(1);
});

test('a plain reply when rich is refused', async () => {
  agent();
  await guest('@companion_bot hi');
  api.fail['answerGuestQuery'] = [apiError(400, 'Bad Request: rich messages are not supported')];
  await finish(onlyTask(), 'completed', 'Hello **there**');
  const [rich, plain] = api.of('answerGuestQuery');
  expect(contentOf(rich)).toHaveProperty('rich_message');
  const content = contentOf(plain);
  expect(content['parse_mode']).toBe('HTML');
  expect(String(content['message_text'])).toContain('<b>there</b>');
});

test('a longest-size answer is the whole reply in a rich message', async () => {
  agent();
  const m = await guest('@companion_bot write it all out');
  const text = longText(MESSAGE_MAX);
  await finish(onlyTask(), 'completed', text);
  const [rich] = api.of('answerGuestQuery');
  const markdown = String((contentOf(rich)['rich_message'] as Json)['markdown']);
  expect(markdown).toContain('line 0 ');
  expect(markdown).toContain((text.trimEnd().split('\n').at(-1) ?? '').slice(-10)); // nothing cut
  expect(m['guest_query_id']).toBeTruthy();
});

test('a longest-size answer on plain text says it is cut instead of just ending', async () => {
  agent();
  await guest('@companion_bot write it all out');
  api.fail['answerGuestQuery'] = [apiError(400, 'Bad Request: rich messages are not supported')];
  await finish(onlyTask(), 'completed', longText(MESSAGE_MAX));
  const [, plain] = api.of('answerGuestQuery');
  const shown = String(contentOf(plain)['message_text']);
  expect(shown).toContain('line 0 ');
  expect(shown).toContain('Too long for a reply here: ask me to continue in private.');
  expect(shown.length).toBeLessThanOrEqual(4096);
});

test('a refused rich edit falls back to HTML', async () => {
  agent();
  const m = await guest('@companion_bot hi');
  const task = onlyTask();
  await tg.guestHoldOver(task.channel, String(m['guest_query_id']));
  api.calls.length = 0;
  api.fail['editMessageText'] = [apiError(400, 'Bad Request: rich messages are not supported here')];
  await finish(task, 'completed', 'Hello **there**');
  const html = editsOf(m).filter((p) => p['parse_mode'] === 'HTML');
  expect(html.length).toBeGreaterThan(0);
  expect(String(html[0]?.['text'])).toContain('<b>there</b>');
});

function files(...names: string[]): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'guest-'));
  return names.map((n) => {
    writeFileSync(join(dir, n), 'x');
    return join(dir, n);
  });
}

const STORAGE = '-100999';

test('files are staged silently in the storage chat and ride in the reply', async () => {
  agent();
  setFeatures('telegram', { guest_files_chat: STORAGE });
  const m = await guest('@companion_bot chart it');
  const task = onlyTask();
  await tg.upload(task.channel, task.thread_ts, files('a.png', 'b.png', 'report.pdf'), 'The charts');
  const staged = api.calls.filter(([method]) => ['sendPhoto', 'sendDocument'].includes(method));
  expect(staged).toHaveLength(3);
  for (const [, p] of staged) {
    expect(p['disable_notification']).toBe(true);
    expect(String(p['chat_id'])).toBe(STORAGE); // never the owner's private chat
  }
  expect(api.of('deleteMessage').map((p) => String(p['chat_id']))).toEqual([STORAGE, STORAGE, STORAGE]);
  await finish(task, 'completed', 'Here is the chart.');
  const rich = editsOf(m).at(-1)?.['rich_message'] as Json;
  const md = String(rich['markdown']);
  expect(md).toContain('Here is the chart.');
  expect(md).toContain('<tg-collage>');
  const media = rich['media'] as { id: string; media: { type: string; media: string } }[];
  expect(media.map((x) => x.media.type).sort()).toEqual(['document', 'photo', 'photo']);
  for (const x of media) {
    expect(md).toContain(`?id=${x.id})`);
    expect(x.media.media.startsWith('small-')).toBe(false); // the larger photo size
  }
});

test('without a storage chat the reply names its files and nothing is uploaded anywhere', async () => {
  agent();
  await guest('@companion_bot chart it');
  const task = onlyTask();
  await tg.upload(task.channel, task.thread_ts, files('a.png', 'report.pdf'), 'The charts');
  expect(api.calls.filter(([method]) => ['sendPhoto', 'sendDocument', 'deleteMessage'].includes(method))).toEqual([]);
  const answered = api.of('answerGuestQuery').at(-1);
  const md = String((contentOf(answered)['rich_message'] as Json)['markdown']);
  expect(md).toContain('The charts');
  expect(md).toContain('a.png, report.pdf');
  expect(md).toContain('continue in private');
});

test('refused media still sends the answer', async () => {
  agent();
  setFeatures('telegram', { guest_files_chat: STORAGE });
  await guest('@companion_bot chart it');
  const task = onlyTask();
  api.fail['answerGuestQuery'] = [apiError(400, 'Bad Request: MEDIA_INVALID')];
  await tg.upload(task.channel, task.thread_ts, files('a.png'), 'Here is the chart.');
  const [refused, sentAlone] = api.of('answerGuestQuery');
  const rich = (x: Json | undefined): Json => (contentOf(x)['rich_message'] ?? {}) as Json;
  expect(rich(refused)['media']).toBeTruthy();
  expect(rich(sentAlone)['media']).toBeUndefined();
  expect(String(rich(sentAlone)['markdown'])).toContain('Here is the chart.');
});

test('files from an earlier turn are not repeated', async () => {
  agent();
  setFeatures('telegram', { guest_files_chat: STORAGE });
  const first = await guest('@companion_bot chart it');
  const task = onlyTask();
  await tg.upload(task.channel, task.thread_ts, files('a.png'));
  await finish(task, 'completed', 'Chart.');
  const second = await guest('@companion_bot and in words?', {
    replyTo: { message_id: first['message_id'], text: 'x' },
  });
  api.calls.length = 0;
  await finish(task, 'completed', 'It went up.');
  expect(editsOf(second).at(-1)?.['rich_message']).not.toHaveProperty('media');
});

test('the reply has no footer', async () => {
  agent();
  const m = await guest('@companion_bot hi');
  await finish(onlyTask(), 'completed', 'Hello.');
  expect(lastMd(m).trim()).toBe('Hello.');
});

test('a guest conversation survives a restart: its state rows are in the store', async () => {
  agent();
  await guest('@companion_bot hi');
  const keys = Object.keys(tg['store'].storeAll()).filter((k) => k.startsWith('tg:guest:'));
  expect(keys.some((k) => k.startsWith('tg:guest:chat:'))).toBe(true);
  expect(keys.some((k) => k.startsWith('tg:guest:conv:'))).toBe(true);
  expect(keys.some((k) => k.startsWith('tg:guest:msg:'))).toBe(true);
  expect(keys.some((k) => k.startsWith('tg:guest:last:'))).toBe(true);
});

test('a guest reply row from before the state machine is read into its state, and a broken one is logged', () => {
  const warn = spyOn(config.log, 'warn');
  tg['store'].storePut({
    'tg:guest:chat:guest_-1_m1': { qid: 'Q1', where: 'Team', at: 1, ts: '5', posted: false, answered: false },
    'tg:guest:chat:guest_-1_m2': { where: 'Team', at: 1, ts: '6', posted: true, answered: true },
    'tg:guest:chat:guest_-1_m3': {
      inline: 'I3',
      where: 'Team',
      at: 1,
      ts: 7,
      answered: true,
      closed: true,
      next: '-1:m4',
    },
    'tg:guest:chat:guest_-1_m5': { where: 42 },
  });
  expect(tg['guestState']('guest_-1_m1')).toMatchObject({ state: 'held', qid: 'Q1', ts: '5' });
  expect(tg['guestState']('guest_-1_m2')).toMatchObject({ state: 'answered' });
  expect(tg['guestState']('guest_-1_m3')).toMatchObject({ state: 'moved', inline: 'I3', ts: '7', next: '-1:m4' });
  expect(tg['guestState']('guest_-1_m5')).toBeNull();
  expect(warn.mock.calls.some((c) => String(c[0]).includes('does not parse'))).toBe(true);
});

test('a guest reply moves only along its machine: held, shown, answered, then moved', async () => {
  agent();
  await guest('@companion_bot hi');
  const task = onlyTask();
  expect(tg['guestState'](task.channel)?.state).toBe('held');
  await tg.guestHoldOver(task.channel, String(tg['guestState'](task.channel)?.qid));
  expect(tg['guestState'](task.channel)?.state).toBe('shown');
  await finish(task, 'completed', 'Hello.');
  expect(tg['guestState'](task.channel)?.state).toBe('answered');
  tg.guestClosed(task.channel);
  expect(tg['guestState'](task.channel)?.state).toBe('moved');
  expect(() => applyState(GUEST, 'moved', { type: 'hold' })).toThrow();
});

// --- a mention in someone's private chat with another person --------------------------------------------------------

const HUDA = user(3003, 'Huda');
const HER_CHAT = { id: Number(OWNER), type: 'private', first_name: 'Sam' };

test("a colleague's mention in someone's private chat stays there", async () => {
  const t3log = agent();
  setSettings({ access: ['3003'] });
  const m = await guest('@companion_bot hello', { frm: HUDA, chat: HER_CHAT });
  const task = onlyTask();
  expect(tg.guestPrivate(task.channel)).toBe(true);
  expect(machine.isColleague(task)).toBe(true);
  expect(task.case).toBeUndefined(); // no copy, no private thread in the owner's chat
  const prompt = t3log.started[0]?.[2] ?? '';
  expect(prompt).toContain('in a private chat with someone');
  expect(prompt).not.toContain('is not an admin');
  await finish(task, 'completed', 'Hi Huda!');
  expect(lastMd(m)).toContain('Hi Huda!');
  expect(toOwner()).toEqual([]);
});

test('"to": "owner" from a mention in someone\'s private chat is refused: it would open a thread of that chat in the owner\'s', async () => {
  agent();
  setSettings({ access: ['3003'] });
  await guest('@companion_bot hello', { frm: HUDA, chat: HER_CHAT });
  const task = onlyTask();
  api.calls.length = 0;
  await agentSends(task, [{ type: 'message', to: 'owner', text: 'A note for you.' }]);
  const it = task.items?.at(-1);
  expect(it?.state).toBe('refused');
  expect(it?.note).toContain('send an "approval"');
  expect(JSON.stringify(api.calls)).not.toContain('A note for you.');
});

test("an approval for a guest mention is asked in the owner's chat, never in the guest's own", async () => {
  agent();
  setSettings({ access: ['3003'] });
  await feed(guestMessage('@companion_bot drop the staging table', { frm: HUDA }));
  const task = onlyTask();
  api.calls.length = 0;
  await agentSends(task, [{ type: 'approval', action: 'Drop the staging table', details: 'x' }]);
  expect(JSON.stringify(toOwner().map(([, p]) => p))).toContain('Approve?');
  const elsewhere = api.calls.filter(([, p]) => String(p['chat_id']) !== OWNER);
  expect(JSON.stringify(elsewhere)).not.toContain('Approve?');
});

test('a guest mention in a group is not a private one', async () => {
  agent();
  await guest('@companion_bot hi');
  expect(tg.guestPrivate(onlyTask().channel)).toBe(false);
  expect(tg.guestPrivate('-100777')).toBe(false);
  expect(tg.isGuest('-100777')).toBe(false);
  expect(tg.isDm('guest_-100777_m1')).toBe(false); // a guest chat is no private chat of the owner's
});

// --- continue in private ---------------------------------------------------------------------------------------------

test('an approval card asked before a move to private still decides after it', async () => {
  agent();
  setSettings({ access: ['3003'] });
  await feed(guestMessage('@companion_bot drop the staging table', { frm: HUDA }));
  const task = Object.values(state.tasks)[0] as Task;
  await agentSends(task, [{ type: 'approval', action: 'Drop the staging table', details: 'x' }]);
  const it = task.items?.at(-1);
  expect(it?.state).toBe('awaiting_owner');
  const oldKey = `${task.channel}:${task.thread_ts}`;
  await agentSends(task, [{ type: 'message', to: 'private', text: "Let's continue here." }]);
  expect(`${task.channel}:${task.thread_ts}`).not.toBe(oldKey);
  expect(state.tasks[oldKey]).toBe(task); // the key stays, so every card and job that names it still finds the task
  await feed(
    callback(`errand_approve|${oldKey}`, {
      mid: Number(it?.card?.ts),
      chat: priv(),
      frm: user(Number(OWNER), 'Owner'),
    }),
  );
  expect(it?.state).not.toBe('awaiting_owner');
});

test('a mention moves to a new private thread when the agent asks', async () => {
  const t3log = agent();
  const m = await guest('@companion_bot send me the details in private');
  const task = onlyTask();
  const { channel: guestCh, thread_ts: guestTs, thread: tid } = task;
  expect(t3log.started[0]?.[2]).toContain('"private"');
  await agentSends(task, [{ type: 'message', to: 'private', text: 'Here are the **details**.' }]);
  expect(task.thread).toBe(tid); // the same T3 chat, now in the asker's private chat
  expect(task.channel).toBe(OWNER);
  expect(Object.values(state.tasks)).toEqual([task]);
  expect(state.tasks[`${guestCh}:${guestTs}`]).toBe(task); // keeps its key
  expect(state.tasks[`${OWNER}:${task.thread_ts}`]).toBeUndefined();
  expect(taskIn(OWNER, task.thread_ts)).toBe(task); // and is found by its new thread
  expect(api.of('createForumTopic')).toHaveLength(1);
  expect(JSON.stringify(toOwner().map(([, p]) => p))).toContain('details');
  expect(lastMd(m)).toContain('continued in private');
  await finish(task, 'completed', 'Anything else?');
  expect(JSON.stringify(toOwner().map(([, p]) => p))).toContain('Anything else?');
  expect(lastMd(m)).not.toContain('Anything else?');
});

test('moving to private carries the files and records the move', async () => {
  agent();
  await guest('@companion_bot send me the report in private');
  const task = onlyTask();
  const key = Object.keys(state.tasks)[0] ?? '';
  const box = join(config.FILES, 'outbox', task.outbox);
  const [report] = files('report.pdf');
  const { mkdirSync, copyFileSync } = await import('node:fs');
  mkdirSync(box, { recursive: true });
  copyFileSync(report ?? '', join(box, 'report.pdf'));
  await agentSends(task, [{ type: 'message', to: 'private', text: 'The report.', files: ['report.pdf'] }]);
  const item = (task.items ?? []).at(-1);
  expect(item?.state).toBe('sent');
  expect(item?.where).toBe('in a new private thread');
  expect(api.of('sendDocument').filter((p) => String(p['chat_id']) === OWNER && p['message_thread_id'])).toHaveLength(
    1,
  );
  expect(state.tasks[key]).toBe(task);
});

test('"private" is refused outside a guest mention', async () => {
  agent();
  await say('hello');
  const task = onlyTask();
  await agentSends(task, [{ type: 'message', to: 'private', text: 'x' }]);
  expect(task.items?.at(-1)?.state).toBe('refused');
});

test('the asker has not started the bot: moving to private fails and the task stays', async () => {
  agent();
  setSettings({ access: ['3003'] });
  const m = await guest('@companion_bot continue in private', { frm: HUDA });
  const task = onlyTask();
  api.handlers['getChat'] = () => {
    throw apiError(400, 'Bad Request: chat not found');
  };
  await agentSends(task, [{ type: 'message', to: 'private', text: 'x' }]);
  expect(task.items?.at(-1)?.state).toBe('refused');
  expect(tg.isGuest(task.channel)).toBe(true);
  expect(editsOf(m).filter((x) => String((x['rich_message'] as Json)['markdown']).includes('continued'))).toEqual([]);
});

// --- the owner's own notes ------------------------------------------------------------------------------------------

test('a message to the owner from a guest mention goes to a new thread in their private chat', async () => {
  agent();
  const m = await guest('@companion_bot send me the details privately');
  const task = onlyTask();
  await agentSends(task, [{ type: 'message', to: 'owner', text: 'The details.' }]);
  await agentSends(task, [{ type: 'message', to: 'owner', text: 'More details.' }]);
  const topics = api.of('createForumTopic').filter((p) => String(p['chat_id']) === OWNER);
  expect(topics).toHaveLength(1); // one thread per conversation, reused
  expect(String(topics[0]?.['name'])).toContain('send me the details privately'); // named after the conversation
  const text = JSON.stringify(toOwner().map(([, p]) => p));
  expect(text).toContain('The details.');
  expect(text).toContain('More details.');
  expect(editsOf(m)).toEqual([]); // the guest reply is untouched
  await guest('@companion_bot another question', { chat: group(-100888, 'Work') });
  const other = Object.values(state.tasks).find((t) => t !== task);
  if (!other) throw new Error('no second task');
  await agentSends(other, [{ type: 'message', to: 'owner', text: 'Other.' }]);
  expect(api.of('createForumTopic').filter((p) => String(p['chat_id']) === OWNER)).toHaveLength(2);
});

test('a login card asked before a move to private still sends the password after it', async () => {
  agent();
  setSettings({ access: ['3003'] });
  await feed(guestMessage('@companion_bot make me a login', { frm: HUDA }));
  const task = Object.values(state.tasks)[0] as Task;
  const oldKey = keyOf(task);
  const secret = randomBytes(6).toString('hex');
  await agentSends(task, [{ type: 'credential', service: 'ExampleApp', username: 'huda', password: secret }]);
  const it = task.items?.at(-1);
  expect(it?.state).toBe('awaiting_owner');
  await agentSends(task, [{ type: 'message', to: 'private', text: "Let's continue here." }]);
  expect(task.channel).not.toBe(oldKey.split(':')[0]);
  await feed(
    callback(`cred_send|${oldKey}`, { mid: Number(it?.card?.ts), chat: priv(), frm: user(Number(OWNER), 'Owner') }),
  );
  expect(it?.state).toBe('sent');
  expect(JSON.stringify(api.calls)).toContain(secret);
});

test('after a move a reply in the old group thread starts a fresh task, and an old card still decides the moved one', async () => {
  const t3log = agent();
  setSettings({ access: ['3003'] });
  const m = await guest('@companion_bot drop the staging table', { frm: HUDA });
  const task = onlyTask();
  await agentSends(task, [{ type: 'approval', action: 'Drop the staging table', details: 'x' }]);
  const it = task.items?.at(-1);
  const oldKey = keyOf(task);
  await agentSends(task, [{ type: 'message', to: 'private', text: "Let's continue here." }]);
  const again = await guest('@companion_bot another thing', { frm: HUDA, replyTo: m });
  const others = Object.values(state.tasks).filter((t) => t !== task);
  expect(others).toHaveLength(1);
  const next = others[0] as Task;
  expect(keyOf(next)).not.toBe(oldKey);
  expect(next.channel).not.toBe(task.channel);
  expect(tg.isGuest(next.channel)).toBe(true);
  expect(next.thread).not.toBe(task.thread);
  expect(t3log.started).toHaveLength(2);
  expect(state.tasks[oldKey]).toBe(task);
  await finish(next, 'completed', 'The other answer.');
  expect(lastMd(again)).toContain('The other answer.');
  await feed(
    callback(`errand_approve|${oldKey}`, {
      mid: Number(it?.card?.ts),
      chat: priv(),
      frm: user(Number(OWNER), 'Owner'),
    }),
  );
  expect(it?.state).not.toBe('awaiting_owner');
  expect(keyOf(next) in state.tasks).toBe(true);
});

test('after a move the old forum topic and the old reply chain each go on in one fresh conversation', async () => {
  const t3log = agent();
  setSettings({ access: ['3003'] });
  const forum = group(-100888, 'Forum', null, true);
  await guest('@companion_bot one', { chat: forum, topic: 5 });
  await agentSends(onlyTask(), [{ type: 'message', to: 'private', text: 'Here.' }]);
  await guest('@companion_bot two', { chat: forum, topic: 5 });
  await guest('@companion_bot three', { chat: forum, topic: 5 });
  await guest('@companion_bot four', { chat: forum, topic: 5 });
  expect(t3log.started).toHaveLength(2);
  const m = await guest('@companion_bot five', { frm: HUDA });
  expect(t3log.started).toHaveLength(3);
  await agentSends(Object.values(state.tasks).at(-1) as Task, [{ type: 'message', to: 'private', text: 'Here too.' }]);
  await guest('@companion_bot six', { frm: HUDA, replyTo: m });
  await guest('@companion_bot seven', { frm: HUDA, replyTo: m });
  expect(t3log.started).toHaveLength(4);
});

test('a message the asker writes in the new private thread follows up the moved task', async () => {
  const t3log = agent();
  await guest('@companion_bot send me the details in private');
  const task = onlyTask();
  await agentSends(task, [{ type: 'message', to: 'private', text: 'Here.' }]);
  t3log.sent.length = 0;
  await say('and also this', {
    chat: priv(),
    message_thread_id: Number(task.thread_ts),
    is_topic_message: true,
  });
  expect(Object.values(state.tasks)).toEqual([task]);
  expect(t3log.sent.map(([tid]) => tid)).toEqual([task.thread]);
  expect(t3log.sent[0]?.[1]).toContain('and also this');
});

// --- continue in private on a real queue -----------------------------------------------------------------------------
// The batch's other items were queued under the key the task had before the move.

const SOCKET = process.env['AGENTLAB_TEST_QUEUE'];

describe.skipIf(!SOCKET)('on a real queue', () => {
  let workers: Worker[] = [];
  beforeEach(() => {
    jobs.useQueues(connection(SOCKET), `-guest-${process.pid}-${Date.now()}`);
    workers = jobs.startWorkers();
  });
  afterEach(async () => {
    for (const w of workers) await w.close();
    for (const q of jobs.queues()) await q.obliterate({ force: true });
    await jobs.closeQueues();
  });

  test('the items after a move to private reach the moved task', async () => {
    agent();
    await guest('@companion_bot send me the details in private');
    const task = onlyTask();
    const oldKey = `${task.channel}:${task.thread_ts}`;
    await agentSends(task, [
      { type: 'message', to: 'private', text: 'First item.' },
      { type: 'message', to: 'thread', text: 'Second item.' },
    ]);
    const states = () => ledger.items(task).map((i) => i.state);
    const end = Date.now() + 10_000;
    while (states().some((s) => s === 'received') && Date.now() < end) await Bun.sleep(20);
    expect(states()).toEqual(['sent', 'sent']);
    expect(task.channel).toBe(OWNER);
    expect(JSON.stringify(toOwner().map(([, p]) => p))).toContain('Second item.');
    expect(state.tasks[oldKey]).toBe(task);
    expect(await outbox.delivering(task)).toBe(false);
  });

  test('after a move a reply in the old group thread starts a fresh task whose items are delivered', async () => {
    agent();
    const m = await guest('@companion_bot send me the details in private');
    const task = onlyTask();
    await agentSends(task, [{ type: 'message', to: 'private', text: 'First item.' }]);
    for (const end = Date.now() + 10_000; !task.moved && Date.now() < end;) await Bun.sleep(20);
    expect(task.moved).toBe(true);
    const old = task.channel;
    const again = await guest('@companion_bot and one more thing', { replyTo: m });
    const fresh = Object.values(state.tasks).filter((t) => t !== task);
    expect(fresh).toHaveLength(1);
    const next = fresh[0] as Task;
    expect(tg.isGuest(next.channel)).toBe(true);
    expect(next.channel).not.toBe(old);
    expect(keyOf(next)).not.toBe(keyOf(task));
    await agentSends(next, [{ type: 'message', to: 'thread', text: 'Fresh answer.' }]);
    const states = () => ledger.items(next).map((i) => i.state);
    const end = Date.now() + 10_000;
    while (states().some((s) => s === 'received') && Date.now() < end) await Bun.sleep(20);
    expect(states()).toEqual(['sent']);
    expect(lastMd(again)).toContain('Fresh answer.'); // its own guest reply
    expect(task.channel).toBe(OWNER); // the moved task is untouched
  });
});

// --- who counts as an admin in a guest chat ------------------------------------------------------------------------------

test("a guest chat's admins are those of the chat the mention came from", async () => {
  agent();
  await guest('@companion_bot hello');
  const ch = onlyTask().channel;
  expect(await tg.isAdmin(ch, String(STRANGER['id']))).toBe(false);
  api.admins = [Number(STRANGER['id'])];
  tg.adminsTtlMs = 0;
  expect(await tg.isAdmin(ch, String(STRANGER['id']))).toBe(true);
  expect(api.of('getChatAdministrators').at(-1)?.['chat_id']).toBe(-100777);
});

test('everyone in a team group counts as an admin of its guest chats', async () => {
  agent();
  await guest('@companion_bot hello');
  setFeatures('telegram', { team_groups: '-100777' });
  api.calls.length = 0;
  expect(await tg.isAdmin(onlyTask().channel, String(STRANGER['id']))).toBe(true);
  expect(api.of('getChatAdministrators')).toEqual([]);
});
