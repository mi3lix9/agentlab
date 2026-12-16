// Scenario 11: a PR review asked for in Telegram (the GitHub side is the fake from reviews.test.ts).
import {
  GROUP,
  OWNER,
  api,
  body,
  everything,
  feed,
  fresh,
  got,
  joinGroup,
  say,
  sent,
  setSettings,
  t3Quiet,
  topicOf,
} from './harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '#tests/backend/support/companion/env.ts';
import { outbox } from '#backend/src/features/outbox/index.ts';
import { reviewing as reviews } from '#backend/src/features/reviews/index.ts';
import { state, type Json, type Task } from '#backend/src/features/tasks/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { FakeGitHub, REPO } from '#tests/backend/support/companion/fakes/github.ts';
import { apiError, message, priv, user } from '@agentlab/platform/chat/telegram/fake';
import { holdReviews, type ReviewQueue } from '#tests/backend/support/companion/helpers-reviews.ts';

const BOT = '@companion_bot';
const LINK = `https://github.com/${REPO}/pull/5922`;

let gh: FakeGitHub;
let told: unknown[][];
let q: ReviewQueue;

beforeEach(async () => {
  await fresh();
  gh = new FakeGitHub();
  spyOn(reviews, 'app').mockReturnValue(gh);
  told = [];
  t3Quiet();
  spyOn(t3, 'startThread').mockImplementation((project, title, msg) => {
    told.push([project, title, msg]);
    return Promise.resolve([`T_REV${told.length}`, '']);
  });
  spyOn(t3, 'agentUp').mockResolvedValue(true);
  spyOn(t3, 'send').mockImplementation((tid, msg) => {
    told.push(['send', tid, msg]);
    return Promise.resolve({ ok: true });
  });
  q = holdReviews();
});

afterEach(() => {
  mock.restore();
});

function onlyTask(): Task {
  const all = Object.values(state.tasks);
  expect(all).toHaveLength(1);
  return got(all[0], 'task');
}

function heldPrs(): number[] {
  return q.held.map((h) => (h.data as { number: number }).number);
}

async function handIn(task: Task, review: Json): Promise<void> {
  writeFileSync(join(outbox.outboxFolder(), task.outbox, 'review.json'), JSON.stringify(review));
  await outbox.tick(task);
  await q.poll();
}

test('a pr link in the private chat opens a topic with the batch card', async () => {
  await say(`${BOT} ${LINK}`);
  const topic = api.of('createForumTopic').at(0);
  expect(topic?.['chat_id']).toBe(Number(OWNER));
  expect(String(topic?.['name'])).toContain('app#5922');
  const tid = Number(topicOf(api));
  const cards = sent(api);
  expect(cards).toHaveLength(1);
  const [m, card] = cards[0] ?? ['', {}];
  expect([m, card['message_thread_id']]).toEqual(['sendRichMessage', tid]);
  expect(body(card)).toContain('Reviewing 1 pull request');
  expect(body(card)).toContain('[#5922](https://github.com/');
  expect(api.of('setMessageReaction').length).toBeGreaterThan(0); // the 👀 on the request
  // the queue starts the review: the lead chat is told about the PR and the card is edited in place
  api.calls = [];
  await q.poll();
  expect(told).toHaveLength(1);
  const [project, title] = told[0] as [string, string];
  expect(project).toBe('/workspace');
  expect(title).toStartWith('Review app#5922');
  const task = onlyTask();
  expect([task.channel, task.thread_ts, task.review?.number]).toEqual([OWNER, String(tid), 5922]);
  expect(api.of('editMessageText').length).toBeGreaterThan(0);
  expect(api.of('createForumTopic')).toEqual([]);
  expect(api.of('editMessageText').every((p) => p['chat_id'] === Number(OWNER))).toBe(true);
});

test('the finished review is a reply in the topic and the card settles', async () => {
  await say(`${BOT} review ${LINK}`);
  await q.poll();
  const task = onlyTask();
  const tid = Number(task.thread_ts);
  api.calls = [];
  await handIn(task, {
    head: 'a'.repeat(40),
    findings: [
      {
        title: 'Retry duplicates the charge',
        severity: 'blocking',
        lane: 'correctness',
        path: 'api/f.py',
        line: 12,
        start_line: 11,
        body: 'When the call times out the retry charges again.',
      },
    ],
  });
  expect(gh.calls.some((c) => c[1].endsWith('/reviews'))).toBe(true); // published on GitHub
  const replies = sent(api).map(([, p]) => p);
  expect(replies.length).toBeGreaterThan(0);
  expect(replies.every((p) => p['message_thread_id'] === tid)).toBe(true);
  expect(everything(api)).toContain('changes requested');
  const card = api.of('editMessageText').at(-1);
  expect(body(card)).toContain('changes requested');
  expect(card?.['chat_id']).toBe(Number(OWNER));
  expect(task.review?.summary).toStartWith('1 new finding (1 blocking)');
});

test('a reply in the review topic reaches the lead chat', async () => {
  await say(`${BOT} ${LINK}`);
  await q.poll();
  const tid = Number(topicOf(api));
  api.calls = [];
  await feed(message('focus on the retry path', { chat: priv(), message_thread_id: tid }));
  const last = told.at(-1) ?? [];
  expect(last[0]).toBe('send');
  expect(String(last[2])).toContain('focus on the retry path'); // one review here: no "which one?"
  expect(api.of('createForumTopic')).toEqual([]);
});

test('a second review joins the running batch', async () => {
  await say(`${BOT} ${LINK}`);
  await q.poll();
  api.calls = [];
  await say(`${BOT} https://github.com/${REPO}/pull/5923`);
  expect(api.of('createForumTopic')).toHaveLength(1); // its own topic for the new message, with a pointer to the batch
  expect(sent(api).some(([, p]) => body(p).includes('Added app#5923') && body(p).includes('t.me/'))).toBe(true);
  expect(state.review_batch?.prs).toHaveLength(2);
});

test('a review in a group is a reply chain', async () => {
  await joinGroup(GROUP);
  const mid = await say(`${BOT} review ${LINK}`, { chat: GROUP });
  expect(api.of('createForumTopic')).toEqual([]);
  const cards = sent(api);
  expect(cards).toHaveLength(1);
  const card = cards[0]?.[1] ?? {};
  expect(card['chat_id']).toBe(GROUP['id']);
  expect((card['reply_parameters'] as Json)['message_id']).toBe(mid);
  await q.poll();
  const task = onlyTask();
  expect([task.channel, task.thread_ts]).toEqual([String(GROUP['id']), String(mid)]);
});

test('a repo the app cannot see is refused in the chat', async () => {
  await say(`${BOT} review https://github.com/other/repo/pull/1`);
  expect(everything(api)).toContain("I can't see other/repo");
  expect(q.held).toEqual([]);
  expect(state.review_batch).toBeUndefined();
});

test('other requests that mention a pr stay tasks', async () => {
  await say(`${BOT} fix the failing test in ${LINK}`);
  await q.poll();
  expect(q.held).toEqual([]);
  expect(Object.keys(state.tasks)).toHaveLength(1);
  expect(String(told[0]?.[2])).toContain('fix the failing test');
});

const ALI = user(4004, 'Ali');

test('the author is told in a dm only when they have started the bot', async () => {
  await joinGroup(GROUP);
  await say('hi', { chat: GROUP, frm: ALI }); // known, but never wrote to the bot
  setSettings({ github_people: [{ github: 'Sam-Example', slack: '4004' }] });
  await say(`${BOT} ${LINK}`);
  await q.poll();
  const task = onlyTask();
  api.fail['getChat'] = [apiError(400, 'Bad Request: chat not found')];
  api.calls = [];
  await handIn(task, {
    head: 'a'.repeat(40),
    findings: [{ title: 'Nit', severity: 'nit', body: 'x', path: 'api/g.py', line: 3 }],
  }); // must not throw; nobody is messaged
  expect(sent(api, 4004)).toEqual([]);
  expect(task.review?.summary).toBeTruthy();
  // once Ali has started the bot, the next reviewed commit reaches him
  await say('/start', { chat: priv(4004), frm: ALI });
  state.authors_told = {};
  api.calls = [];
  const review = task.review;
  if (!review) throw new Error('no review');
  await reviews.tellAuthor({ ...review, summary: 'x' }, 'changes', 'https://github.com/review/1');
  const dms = sent(api, 4004);
  expect(dms).toHaveLength(1);
  expect(body(dms[0]?.[1])).toContain('reviewed your pull request');
  expect(body(dms[0]?.[1])).not.toContain('tg://');
});

// --- who may ask: Telegram has no workspace to tell "the team", so 'team' (the hub's default) means 'access' ---------

for (const setting of ['team', 'access']) {
  test(`a stored or default ${setting} setting lets only people with access ask for reviews`, async () => {
    const colleague = user(3003, 'Alex');
    setSettings({ review_requests: setting, access: ['3003'] });
    await say(`${BOT} ${LINK}`, { chat: priv(3003), frm: colleague });
    expect(heldPrs()).toEqual([5922]); // queued for the batch
    expect(told).toEqual([]);
    q.held.length = 0;
    delete state.review_batch;
    api.calls = [];
    await say(`${BOT} ${LINK}`, { chat: priv(2002), frm: user(2002, 'Mallory') });
    expect(q.held).toEqual([]);
    const refusals = sent(api);
    expect(refusals).toHaveLength(1);
    const refusal = refusals[0]?.[1] ?? {};
    expect(refusal['chat_id']).toBe(2002);
    expect(body(refusal)).toContain('only take tasks from my owner');
    expect(body(refusal)).not.toContain('review a pull request'); // not offered to someone who may not ask
  });
}

test('the default setting is people with access here', async () => {
  expect(config.setting('review_requests')).toBe('access'); // nothing stored: no Slack-only 'team' default
  const field = config.SCHEMA.find((f) => f.key === 'review_requests');
  expect((field?.options ?? []).map((o) => o.value)).toEqual(['access', 'off']);
  await say(`${BOT} ${LINK}`, { chat: priv(2002), frm: user(2002, 'Mallory') });
  expect(q.held).toEqual([]);
  expect(told).toEqual([]);
});
