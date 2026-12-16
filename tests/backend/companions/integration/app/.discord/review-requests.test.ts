// A PR review asked for in Discord (the GitHub side is the fake from reviews.test.ts).
import {
  SERVER,
  api,
  body,
  dmOf,
  everything,
  fresh,
  got,
  ownerDm,
  say,
  sent,
  setSettings,
  t3Quiet,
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
import { BOT_ID, FRIEND, STRANGER, apiError, user } from '@agentlab/platform/chat/discord/fake';
import { holdReviews, type ReviewQueue } from '#tests/backend/support/companion/helpers-reviews.ts';

const BOT = `<@${BOT_ID}>`;
const LINK = `https://github.com/${REPO}/pull/5922`;
const raw = (id: string): string => id.replace(/^discord:/, '');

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

test('a pr link in the private chat answers with the batch card', async () => {
  const mid = await say(`${BOT} ${LINK}`);
  const dm = raw(ownerDm());
  const cards = sent(dm);
  expect(cards).toHaveLength(1);
  const [, card] = cards[0] ?? ['', {}];
  expect(card['message_reference']).toEqual({ message_id: mid, fail_if_not_exists: false }); // a reply: no threads in a DM
  expect(body(card)).toContain('Reviewing 1 pull request');
  expect(body(card)).toContain('[#5922](https://github.com/');
  expect(api.of('PUT', /reactions/).length).toBeGreaterThan(0); // the 👀 on the request
  // the queue starts the review: the lead chat is told about the PR and the card is edited in place
  api.calls = [];
  await q.poll();
  expect(told).toHaveLength(1);
  const [project, title] = told[0] as [string, string];
  expect(project).toBe('/workspace');
  expect(title).toStartWith('Review app#5922');
  const task = onlyTask();
  expect([task.channel, task.thread_ts, task.review?.number]).toEqual([ownerDm(), mid, 5922]);
  expect(api.of('PATCH').length).toBeGreaterThan(0);
  expect(api.of('PATCH').every(([, r]) => r.startsWith(`/channels/${dm}/`))).toBe(true);
});

test('the finished review is a reply in the chain and the card settles', async () => {
  const mid = await say(`${BOT} review ${LINK}`);
  await q.poll();
  const task = onlyTask();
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
  const replies = sent(raw(ownerDm())).map(([, p]) => p);
  expect(replies.length).toBeGreaterThan(0);
  expect(replies.every((p) => (p['message_reference'] as { message_id: string }).message_id === mid)).toBe(true);
  expect(everything()).toContain('changes requested');
  const card = api.of('PATCH').at(-1);
  expect(body(card?.[2])).toContain('changes requested');
  expect(card?.[1]).toStartWith(`/channels/${raw(ownerDm())}/`);
  expect(task.review?.summary).toStartWith('1 new finding (1 blocking)');
});

test('a reply in the review chain reaches the lead chat', async () => {
  const mid = await say(`${BOT} ${LINK}`);
  await q.poll();
  api.calls = [];
  await say('focus on the retry path', { reply: mid });
  const last = told.at(-1) ?? [];
  expect(last[0]).toBe('send');
  expect(String(last[2])).toContain('focus on the retry path'); // one review here: no "which one?"
});

test('a second review joins the running batch and links to it', async () => {
  await say(`${BOT} ${LINK}`);
  await q.poll();
  api.calls = [];
  await say(`${BOT} https://github.com/${REPO}/pull/5923`);
  expect(
    sent(raw(ownerDm())).some(
      ([, p]) => body(p).includes('Added app#5923') && body(p).includes('discord.com/channels/'),
    ),
  ).toBe(true);
  expect(state.review_batch?.prs).toHaveLength(2);
});

test('a review in a server channel is a thread there', async () => {
  const mid = await say(`${BOT} review ${LINK}`, { channel: SERVER });
  expect(api.of('POST', /threads$/)).toHaveLength(1);
  const cards = sent();
  expect(cards).toHaveLength(1);
  expect(cards[0]?.[0]).toBe(mid); // the thread's channel
  await q.poll();
  const task = onlyTask();
  expect([task.channel, task.thread_ts]).toEqual([SERVER, mid]);
});

test('a repo the app cannot see is refused in the chat', async () => {
  await say(`${BOT} review https://github.com/other/repo/pull/1`);
  expect(everything()).toContain("I can't see other/repo");
  expect(q.held).toEqual([]);
  expect(state.review_batch).toBeUndefined();
});

const ALI = user('1100000000000000004', 'Ali');

test('the author is told in a dm only when Discord opens one', async () => {
  await say('hi', { channel: SERVER, by: ALI }); // known, but never wrote to the bot
  setSettings({ github_people: [{ github: 'Sam-Example', slack: `discord:${ALI.id}` }] });
  await say(`${BOT} ${LINK}`);
  await q.poll();
  const task = onlyTask();
  api.fail('POST', /users\/@me\/channels/, apiError(403, 50007, 'Cannot send messages to this user'));
  api.calls = [];
  await handIn(task, {
    head: 'a'.repeat(40),
    findings: [{ title: 'Nit', severity: 'nit', body: 'x', path: 'api/g.py', line: 3 }],
  }); // must not throw; nobody is messaged
  expect(sent(raw(dmOf(ALI)))).toEqual([]);
  expect(task.review?.summary).toBeTruthy();
  // once Discord opens the DM, the next reviewed commit reaches them
  state.authors_told = {};
  api.calls = [];
  const review = task.review;
  if (!review) throw new Error('no review');
  await reviews.tellAuthor({ ...review, summary: 'x' }, 'changes', 'https://github.com/review/1');
  const dms = sent(raw(dmOf(ALI)));
  expect(dms).toHaveLength(1);
  expect(body(dms[0]?.[1])).toContain('reviewed your pull request');
});

// --- who may ask: Discord has no workspace to tell "the team", so 'team' (the hub's default) means 'access' ----------

for (const setting of ['team', 'access']) {
  test(`a stored or default ${setting} setting lets only people with access ask for reviews`, async () => {
    setSettings({ review_requests: setting, access: [`discord:${FRIEND.id}`] });
    await say(`${BOT} ${LINK}`, { channel: dmOf(FRIEND), by: FRIEND });
    expect(heldPrs()).toEqual([5922]); // queued for the batch
    expect(told).toEqual([]);
    q.held.length = 0;
    delete state.review_batch;
    api.calls = [];
    await say(`${BOT} ${LINK}`, { channel: dmOf(STRANGER), by: STRANGER });
    expect(q.held).toEqual([]);
    const refusals = sent(raw(dmOf(STRANGER)));
    expect(refusals).toHaveLength(1);
    expect(body(refusals[0]?.[1])).toContain('only take tasks from my owner');
    expect(body(refusals[0]?.[1])).not.toContain('review a pull request'); // not offered to someone who may not ask
  });
}

test('the default setting is people with access here', async () => {
  expect(config.setting('review_requests')).toBe('access'); // nothing stored: no Slack-only 'team' default
  const field = config.SCHEMA.find((f) => f.key === 'review_requests');
  expect((field?.options ?? []).map((o) => o.value)).toEqual(['access', 'off']);
  await say(`${BOT} ${LINK}`, { channel: dmOf(STRANGER), by: STRANGER });
  expect(q.held).toEqual([]);
  expect(told).toEqual([]);
});
