import {
  COMPANION_DIR,
  OWNER,
  bot,
  click,
  ended,
  fresh,
  got,
  press,
  slack,
  t3Quiet,
  taskAt,
} from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { POLL_FIELDS, events, fromColumns } from '@agentlab/platform/companion';
import type { HubAsk } from '@agentlab/core/hub-companion';
import { and, eq } from 'drizzle-orm';
import { asks, publish } from '#backend/src/features/companions/index.ts';
import { useSlack } from '#backend/src/features/channels/index.ts';
import { migrateAsks as migrateHubAsks } from '#backend/src/features/companions/migrations/hub-asks.ts';
import { COMP, config } from '#tests/backend/support/companion/env.ts';
import { outbox } from '#backend/src/features/outbox/index.ts';
import { pollOptions, pollVoters, pollsTable } from '#backend/src/features/posts/index.ts';
import * as polls from '#backend/src/features/posts/utils/polls.ts';
import * as posts from '#backend/src/features/posts/utils/posts.ts';
import { bridgeClient as t3, projects } from '#backend/src/features/chats/index.ts';
import {
  decisions,
  jobs,
  keyOf,
  ledger,
  machine,
  settled,
  state,
  store,
  tasking as tasks,
  type Json,
  type Poll,
  type Task,
} from '#backend/src/features/tasks/index.ts';
import { say } from '@agentlab/platform/chat/when';
import { DAY_MS, HOUR_MS, MINUTE_MS, SECOND_MS, stamp } from '@agentlab/platform/utils/time';
import { Effect } from 'effect';
import { agentSends, receipts } from '#tests/backend/support/companion/helpers-decisions.ts';
import { knowPeople, pythonAsk } from '#tests/backend/support/companion/helpers-routing.ts';
import { aSnapshot } from '#tests/backend/support/companion/helpers-tasks.ts';

// The hub's asks the Python companion left in a folder, queued by the first-start migration.
const migrateAsks = (dir: string): Promise<number> => Effect.runPromise(migrateHubAsks(config, dir));

const IN_AN_HOUR = new Date(Date.now() + 3600_000).toISOString();
let told: string[] = [];
let n = 0;

beforeEach(async () => {
  await fresh();
  useSlack(slack);
  polls.useSlackPolls(slack); // wiring's job while Slack runs
  await knowPeople();
  publish.reset();
  t3Quiet();
  told = [];
  spyOn(t3, 'startThread').mockImplementation((_project, _title, message) => {
    told.push(message);
    return Promise.resolve(['T_ASK', '']);
  });
});

afterEach(() => {
  mock.restore();
  decisions.reset(); // the hub's answers (a decision that is gone) outlive the file otherwise
  projects.useProfiles(null);
});

// The hub asks (contracts' hubCompanion.ask), each under an id of its own.
async function take(ask: HubAsk): Promise<void> {
  await asks.take(`hub:ask:${++n}`, ask);
  await settled();
}

// Start an ask from the hub -> [task, its outbox, the prompt sent].
async function started(text: string, channel: string, review: boolean): Promise<[Task, string, string]> {
  await take({ type: 'task', text, channel, review });
  const all = Object.values(state.tasks);
  expect(all).toHaveLength(1);
  const task = got(all[0], 'task');
  const box = join(outbox.outboxFolder(), task.outbox);
  mkdirSync(box, { recursive: true });
  return [task, box, told[0] ?? ''];
}

function channelPosts(channel: string): Json[] {
  return bot.messages.filter((m) => m.channel === channel);
}

function toTech(text: string, more: Json = {}): Json {
  return { type: 'message', to: '#ask-tech', text, ...more };
}

interface Receipt {
  state: string;
  meaning: string;
  note: string;
}
function lastReceipt(box: string): Receipt {
  return (receipts(box) as Receipt[]).at(-1) as Receipt;
}

// Every ask the Python hub wrote into the companion's asks folder (hub/store/companions.py).
const HUB_WRITES: Json[] = [
  { text: 'Announce the freeze', channel: 'C_TECH', review: true, at: 1 },
  { type: 'decide', decision: 'd1', approve: true, at: 1 },
  { type: 'pulls', at: 1 },
  { type: 'channels', at: 1 },
  { type: 'review', repo: 'example/app', number: 12, at: 1 },
  { type: 'poll', poll: 'p1', multiple: true, closes: 2, close: true },
  { type: 'remirror', task: 'D1:1.0', at: 1 },
];

test('every ask the Python hub left is queued once, under the ask- job id the hub asks get now', async () => {
  const queued: [string, unknown][] = [];
  spyOn(jobs, 'enqueue').mockImplementation((_def, data, opts) => {
    queued.push([opts?.jobId ?? '', data]);
    return Promise.resolve(opts?.jobId ?? '');
  });
  const dir = join(COMP.dir, 'asks');
  HUB_WRITES.forEach((ask, i) => {
    pythonAsk(`17646${i}.json`, ask, dir);
  });
  pythonAsk('1764699.json.tmp', '{"type": "pu', dir); // half written: not an ask yet
  expect(await migrateAsks(dir)).toBe(HUB_WRITES.length);
  expect(queued.map(([id]) => id)).toEqual(HUB_WRITES.map((_, i) => `ask-python-17646${i}`));
  expect(queued.map(([, d]) => (d as { ask: HubAsk }).ask)).toEqual([
    { type: 'task', text: 'Announce the freeze', channel: 'C_TECH', review: true },
    { type: 'decide', decision: 'd1', approve: true },
    { type: 'pulls' },
    { type: 'channels' },
    { type: 'review', repo: 'example/app', number: 12 },
    { type: 'poll', poll: 'p1', multiple: true, closes: 2, close: true },
    { type: 'remirror', task: 'D1:1.0' },
  ]);
  expect(readdirSync(dir)).toEqual(['1764699.json.tmp']);
  expect(await migrateAsks(dir)).toBe(0); // once
});

test('an ask it cannot read is removed and logged', async () => {
  const dir = join(COMP.dir, 'asks-unreadable');
  pythonAsk('1.json', { type: 'shout', at: 1 }, dir);
  pythonAsk('2.json', 'not json', dir);
  expect(await migrateAsks(dir)).toBe(0);
  expect(readdirSync(dir)).toEqual([]);
  const failed = COMP.db
    .select()
    .from(events)
    .all()
    .filter(
      (e) =>
        e.kind === 'failed' && !e.ok && ['1.json', '2.json'].some((n) => e.title === `Could not read the hub ask ${n}`),
    );
  expect(failed).toHaveLength(2);
});

test("the hub's id behind an ask- prefix is the job id, so an ask sent again is taken once", async () => {
  await asks.take('hub:ask:same', { type: 'task', text: 'Announce the freeze', channel: 'C_TECH', review: true });
  await asks.take('hub:ask:same', { type: 'task', text: 'Announce the freeze', channel: 'C_TECH', review: true });
  await settled();
  expect(jobs.inlineRuns().map((r) => r.id)).toEqual(['ask-hub-ask-same']);
  expect(Object.keys(state.tasks)).toHaveLength(1);
});

test('a whole-number hub id (BullMQ refuses it bare) is queued as ask-3, and taken once when sent again', async () => {
  expect(asks.jobId('3')).toBe('ask-3');
  const ask: HubAsk = { type: 'task', text: 'Announce the freeze', channel: 'C_TECH', review: true };
  await asks.take('3', ask);
  await asks.take('3', ask);
  await settled();
  expect(jobs.inlineRuns().map((r) => r.id)).toEqual(['ask-3']);
  expect(Object.keys(state.tasks)).toHaveLength(1);
});

test("the hub's channel refresh publishes the channel it was just invited to", async () => {
  if (!slack) return;
  await slack.refreshChannels();
  spyOn(bot.conversations, 'list').mockResolvedValue({
    ok: true,
    channels: [{ id: 'C_NEW', name: 'launch', is_member: true }],
  });
  await take({ type: 'channels' });
  const beat = JSON.parse(readFileSync(join(COMPANION_DIR, 'heartbeat.json'), 'utf8')) as { channels: Json[] };
  expect(beat.channels).toEqual([{ app: 'slack', id: 'C_NEW', name: 'launch', member: true }]);
});

test("an ask is taken once and starts the agent in the owner's DM", async () => {
  const [task, , prompt] = await started('Announce the deploy freeze on Thursday', 'C_TECH', true);
  expect(task.channel).toBe('D_OWNER');
  expect(task.thread).toBe('T_ASK');
  for (const s of ['deploy freeze', 'C_TECH', '#ask-tech', 'send.json', '"type"', 'receipts.json']) {
    expect(prompt).toContain(s);
  }
  expect(bot.text()).toContain('From the hub');
  expect(machine.running(task)).toBe(true);
  expect(task.party).toEqual({ kind: 'owner', user: OWNER });
});

test('T3 not answering is retried, and the last try says why', async () => {
  spyOn(t3, 'startThread').mockResolvedValue([null, 'T3 is restarting']);
  const job = { id: 'hub-ask-x', data: {}, attemptsMade: 0, opts: { attempts: 8 }, updateData: async () => {} };
  const ask = { type: 'task', text: 'Announce it', channel: '', review: true } as const;
  const data = { id: 'hub:ask:x', ask };
  expect(asks.start(ask, data, job as never)).rejects.toThrow('T3 is restarting');
  await settled();
  expect(Object.keys(state.tasks)).toEqual([]);
  const heads = bot.messages.length;
  await asks.start(ask, { ...data, head: '1.0' }, { ...job, attemptsMade: 7 } as never);
  expect(bot.messages).toHaveLength(heads + 1); // the head is not posted again
  expect(bot.text()).toContain("I couldn't start on it: T3 is restarting");
});

test("a post waits for the owner's tap and only the owner can give it", async () => {
  const [task] = await started('Announce the freeze', 'C_TECH', true);
  await agentSends(task, [toTech('Deploy freeze on Thursday.')]);
  expect(channelPosts('C_TECH')).toEqual([]);
  const pending = ledger.pending(task);
  expect(pending).toHaveLength(1);
  const it = got(pending[0], 'pending item');
  expect(it.state).toBe('awaiting_owner');
  expect(publish.card('k', task).waiting).toBe('post');
  await click('post_send', 'U_ALEX');
  expect(channelPosts('C_TECH')).toEqual([]);
  expect(it.state).toBe('awaiting_owner');
  await click('post_send');
  expect(channelPosts('C_TECH')[0]?.['text']).toBe('Deploy freeze on Thursday.');
  expect(it.history.map((h) => h[0])).toEqual(['received', 'awaiting_owner', 'approved', 'sent']);
});

test("don't post posts nothing", async () => {
  const [task, box] = await started('x', 'C_TECH', true);
  await agentSends(task, [toTech('Hello')]);
  await click('post_skip');
  expect(channelPosts('C_TECH')).toEqual([]);
  const last = lastReceipt(box);
  expect([last.state, last.meaning]).toEqual(['rejected', 'rejected by the owner']);
});

test('without review it goes out at once', async () => {
  const [task] = await started('x', 'C_TECH', false);
  await agentSends(task, [toTech('Hello all')]);
  expect(channelPosts('C_TECH')[0]?.['text']).toBe('Hello all');
});

test('a channel the companion is not in is refused with how to fix it', async () => {
  const [task, box] = await started('x', '', false);
  await agentSends(task, [{ type: 'message', to: 'C_ELSEWHERE', text: 'Hello' }]);
  expect(channelPosts('C_ELSEWHERE')).toEqual([]);
  expect(lastReceipt(box).note).toContain('/invite @Leafy');
  expect(bot.text()).toContain('/invite @Leafy'); // and the owner is told where they follow the task
});

test('two posts wait side by side and each card decides its own', async () => {
  const [task] = await started('x', 'C_TECH', true);
  await agentSends(task, [toTech('First'), toTech('Second')]);
  expect(ledger.pending(task)).toHaveLength(2);
  await click('post_send', OWNER, 1);
  await click('post_skip', OWNER, 0);
  expect(channelPosts('C_TECH').map((m) => m['text'])).toEqual(['Second']);
  expect(ledger.items(task).map((i) => i.state)).toEqual(['rejected', 'sent']);
});

test.each([
  [{ to: '#ask-tech', text: 'x' }, '"type" is missing'],
  [{ type: 'message', to: '#ask-tech' }, 'no text and no files'],
  [{ type: 'approval', details: 'x' }, 'needs an "action"'],
  [{ type: 'edit', id: '9', text: 'x' }, 'names no message this task sent'],
])('an item that says too little is refused, never guessed: %j', async (item, why) => {
  const [task, box] = await started('x', 'C_TECH', true);
  await agentSends(task, [item]);
  const all = receipts(box) as Receipt[];
  expect(all).toHaveLength(1);
  expect(all[0]?.state).toBe('refused');
  expect(all[0]?.note).toContain(why);
  expect(channelPosts('C_TECH')).toEqual([]);
});

test.each([
  [{ question: 'Lunch?', options: ['Pizza'], closes: IN_AN_HOUR }, '2 to 10'],
  [{ question: 'Lunch?', options: ['A', 'B'], closes: 'tomorrow' }, 'ISO 8601'],
  [{ question: 'Lunch?', options: ['A', 'B'], closes: '2020-01-01T10:00:00+03:00' }, 'in the future'],
])('a bad poll is refused: %j', (poll, problem) => {
  const [post, why] = posts.parse({ channel: 'C_TECH', poll });
  expect(post).toBeNull();
  expect(why).toContain(problem);
});

async function aPoll(): Promise<[Task, Poll]> {
  const [task] = await started('Lunch poll', 'C_RANDOM', false);
  await agentSends(task, [
    {
      type: 'message',
      to: '#random',
      text: 'Team lunch on Thursday!',
      poll: { question: 'Where?', options: ['Pizza', 'Shawarma', 'Sushi'], closes: IN_AN_HOUR },
    },
  ]);
  const all = Object.values(state.polls);
  expect(all).toHaveLength(1);
  return [task, got(all[0], 'poll')];
}

async function vote(p: Poll, who: string, option: string): Promise<void> {
  const i = p.options.indexOf(option);
  await press({ actions: [{ action_id: `poll_vote_${i}`, value: `${p.id}:${i}` }], user: { id: who } });
}

test('anyone can vote once and take it back', async () => {
  const [task, p] = await aPoll();
  expect(bot.actions()).toContainEqual(['poll_vote_0', 'poll_vote_1', 'poll_vote_2']);
  await vote(p, 'U_A', 'Pizza');
  await vote(p, 'U_B', 'Pizza');
  await vote(p, 'U_A', 'Sushi');
  expect(polls.counts(p)).toEqual([1, 0, 1]);
  await vote(p, 'U_B', 'Pizza');
  expect(polls.counts(p)).toEqual([0, 0, 1]);
  expect(JSON.stringify(bot.updates.at(-1))).toContain('1 vote');
  expect(publish.card('k', task).status).toBe('working');
  expect(publish.card('k', task).outcome).toContain('Poll open');
});

test('the poll closes on time and announces the winner', async () => {
  const [task, p] = await aPoll();
  await vote(p, 'U_A', 'Shawarma');
  await vote(p, 'U_B', 'Shawarma');
  await vote(p, 'U_C', 'Pizza');
  await polls.tick();
  expect(p.state).toBe('open');
  p.closes = Date.now() - SECOND_MS;
  await polls.tick();
  await settled();
  expect(p.state).toBe('closed');
  const announce = channelPosts('C_RANDOM').at(-1) ?? {};
  expect(announce['thread_ts']).toBe(p.ts);
  expect(announce['reply_broadcast']).toBeTruthy();
  expect(JSON.stringify(announce['blocks'])).toContain('**Shawarma** wins with 2 of 3 votes');
  await vote(p, 'U_D', 'Pizza');
  expect(polls.counts(p)).toEqual([1, 2, 0]);
  ended(task);
  expect(publish.card('k', task).status).toBe('done');
});

test('a tie and an empty poll say so', async () => {
  const [, p] = await aPoll();
  expect(polls.result(p)).toContain('no votes');
  await vote(p, 'U_A', 'Pizza');
  await vote(p, 'U_B', 'Sushi');
  expect(polls.result(p)).toContain('A tie between **Pizza** and **Sushi**');
});

test('only the owner can close a poll early', async () => {
  const [, p] = await aPoll();
  const body = {
    actions: [{ action_id: 'poll_close', value: p.id }],
    channel: { id: 'D_OWNER' },
    container: { message_ts: '1.0' },
  };
  await press({ ...body, user: { id: 'U_ALEX' } });
  expect(p.state).toBe('open');
  await press({ ...body, user: { id: OWNER } });
  expect(p.state).toBe('closed');
});

// A task started by a tag in #random -> [task, outbox, prompt].
async function tagged(): Promise<[Task, string, string]> {
  spyOn(t3, 'startThread').mockImplementation((_project, _title, message) => {
    told.push(message);
    return Promise.resolve(['T_TAG', '']);
  });
  projects.useProfiles(() => new Map());
  await tasks.start('C_RANDOM', '70.1', '70.2', '<@BCOMPANION> make a poll ends at 2pm');
  await settled();
  const task = taskAt('C_RANDOM', '70.1');
  const box = join(outbox.outboxFolder(), task.outbox);
  mkdirSync(box, { recursive: true });
  return [task, box, told[0] ?? ''];
}

const LUNCH = {
  type: 'message',
  to: '#random',
  text: 'Lunch on Thursday: pick a place!\n- Peradiz (Indian): https://maps.app.goo.gl/kRDMYyC9x8qAdJpYA',
  poll: { question: 'Where do we eat?', options: ['Peradiz (Indian)', 'Fatto (Italian)'], closes: IN_AN_HOUR },
};

test('the agent is told it can post here without a preview', async () => {
  const [, , prompt] = await tagged();
  for (const s of ['send.json', 'C_RANDOM', '"thread": this thread, at once', 'Messages to this channel go at once']) {
    expect(prompt).toContain(s);
  }
});

test('a poll asked for in a channel is a new message there at once', async () => {
  const [task] = await tagged();
  await agentSends(task, [LUNCH]);
  const p = got(Object.values(state.polls)[0], 'poll');
  const pollMsg = bot.messages.find((m) => m.channel === 'C_RANDOM' && m['text'] === 'Where do we eat?');
  expect(pollMsg).toBeDefined();
  expect(pollMsg && 'thread_ts' in pollMsg).toBe(false);
  expect(JSON.stringify(bot.actions())).not.toContain('post_send');
  const inThread = bot.messages.filter((m) => m.channel === 'C_RANDOM' && m['thread_ts'] === '70.1');
  expect(JSON.stringify(inThread)).not.toContain('Poll posted in #'); // the line saying what was sent is the owner's alone
  const ownerDm = bot.messages.filter((m) => m.channel === 'D_OWNER');
  expect(JSON.stringify(ownerDm)).toContain('Poll posted in #');
  const buttons = ownerDm.map((m) =>
    ((m['blocks'] as Json[] | undefined) ?? [])
      .filter((b) => b['type'] === 'actions')
      .flatMap((b) => (b['elements'] as Json[]).map((e) => e['action_id'])),
  );
  expect(buttons).toContainEqual(['poll_close']);
  expect(p.channel).toBe('C_RANDOM');
});

test('once posted, the turn ends answered with nothing more in the thread; or silent on purpose', async () => {
  const [task] = await tagged();
  await agentSends(task, [LUNCH]);
  const before = bot.messages.length;
  task.latest = 'The poll is up.';
  await tasks.finishTurn(task, { ...aSnapshot('completed'), last_done: null });
  await settled();
  expect(bot.messages).toHaveLength(before);
  expect(machine.outcome(task)).toBe('answered');
  const [other] = await tagged();
  await agentSends(other, [{ type: 'no_action', why: 'the poll is up' }]);
  other.latest = 'The poll is up.';
  await tasks.finishTurn(other, { ...aSnapshot('completed'), last_done: null });
  await settled();
  expect(machine.outcome(other)).toBe('silent');
  expect(ledger.items(other).at(-1)?.state).toBe('silent');
});

test('a post for another channel still asks first', async () => {
  const [task] = await tagged();
  await agentSends(task, [toTech('Hello tech')]);
  expect(channelPosts('C_TECH')).toEqual([]);
  expect(bot.actions()).toContainEqual(['post_send', 'post_skip']);
});

test('a message by DM is previewed even when asked in the channel', async () => {
  const [task, , prompt] = await tagged();
  expect(prompt).toContain('"to"');
  await agentSends(task, [
    { type: 'message', to: ['Ali', 'Ali Khan'], text: 'Sam asked me to let you know: lunch at 2.' },
  ]);
  expect(channelPosts('D_U_ALI')).toEqual([]);
  expect(bot.text()).toContain('<@U_ALI>, <@U_ALI2> by DM');
  await click('post_send');
  expect(String(channelPosts('D_U_ALI')[0]?.['text'])).toStartWith('Sam asked me');
  expect(channelPosts('D_U_ALI2').length).toBeGreaterThan(0);
  expect(bot.text()).toContain('Message sent to Ali, Ali Khan by DM');
});

test('an unclear person is refused with why', async () => {
  const [task] = await tagged();
  await agentSends(task, [{ type: 'message', to: 'Al', text: 'Hi' }]);
  expect(bot.text()).toContain('matches 2 people');
  expect(JSON.stringify(bot.actions())).not.toContain('post_send');
});

test('multiple choice lets people pick several and take one back', async () => {
  const [task] = await started('x', 'C_RANDOM', false);
  await agentSends(task, [
    {
      type: 'message',
      to: '#random',
      text: '',
      poll: { question: 'Which days?', options: ['Mon', 'Tue', 'Wed'], closes: IN_AN_HOUR, multiple: true },
    },
  ]);
  const p = got(Object.values(state.polls)[0], 'poll');
  await vote(p, 'U_A', 'Mon');
  await vote(p, 'U_A', 'Wed');
  await vote(p, 'U_B', 'Wed');
  expect(polls.counts(p)).toEqual([1, 0, 2]);
  expect(polls.voters(p)).toBe(2);
  await vote(p, 'U_A', 'Mon');
  expect(p.votes['U_A']).toEqual([2]);
  expect(JSON.stringify(bot.updates.at(-1))).toContain('pick as many as you like');
  expect(polls.result(p)).toContain('**Wed** wins: 2 of the 2 people who voted picked it');
});

test('votes are public with pictures and names', async () => {
  const [, p] = await aPoll();
  await vote(p, 'U_ALEX', 'Shawarma');
  await vote(p, OWNER, 'Shawarma');
  const blocks = (bot.updates.at(-1)?.['blocks'] ?? []) as Json[];
  const row = blocks.find((b) => b['type'] === 'context' && (b['elements'] as Json[])[0]?.['type'] === 'image');
  const elements = (row?.['elements'] ?? []) as Json[];
  expect(elements.slice(0, -1).map((e) => e['image_url'])).toEqual([
    'https://img/U_ALEX.png',
    `https://img/${OWNER}.png`,
  ]);
  expect(elements.at(-1)?.['text']).toBe('Alex, Sam');
  expect(polls.result(p)).toContain('- Shawarma: 2 (Alex, Sam)');
});

async function change(task: Task, fields: Json) {
  await agentSends(task, [{ type: 'poll_change', ...fields }]);
  return ledger.items(task).at(-1);
}

test('the agent can switch a poll to single choice keeping each latest pick', async () => {
  const [task, p] = await aPoll();
  p.multiple = true;
  await vote(p, 'U_A', 'Sushi');
  await vote(p, 'U_A', 'Pizza');
  await vote(p, 'U_B', 'Shawarma');
  const it = await change(task, { poll: p.id, multiple: false });
  expect(p.multiple).toBe(false);
  expect(p.votes).toEqual({ U_A: [0], U_B: [1] });
  expect(bot.text()).toContain('1 person had several picks; their latest was kept');
  expect([it?.kind, it?.state]).toEqual(['poll_change', 'applied']);
});

test('the page can change the closing time and close a poll', async () => {
  const [, p] = await aPoll();
  const later = Date.now() + 2 * HOUR_MS;
  await take({ type: 'poll', poll: p.id, closes: later });
  expect(p.closes).toBe(later);
  expect(bot.text()).toContain('from the hub');
  await take({ type: 'poll', poll: p.id, closes: Date.now() - MINUTE_MS });
  expect(p.closes).toBe(later);
  await take({ type: 'poll', poll: p.id, close: true });
  expect(p.state).toBe('closed');
});

test('polls are published for the page with their voters', async () => {
  const [, p] = await aPoll();
  await vote(p, 'U_ALEX', 'Sushi');
  publish.reset();
  await publish.now();
  const row = COMP.db.select().from(pollsTable).where(eq(pollsTable.id, p.id)).get();
  const data = fromColumns(POLL_FIELDS, row ?? {});
  expect(row?.open).toBe(true);
  expect(data['question']).toBe('Where?');
  const sushi = COMP.db
    .select()
    .from(pollOptions)
    .where(and(eq(pollOptions.pollId, p.id), eq(pollOptions.label, 'Sushi')))
    .get();
  expect(sushi?.votes).toBe(1);
  const voters = COMP.db
    .select()
    .from(pollVoters)
    .where(and(eq(pollVoters.pollId, p.id), eq(pollVoters.option, sushi?.position ?? -1)))
    .all();
  expect(voters.map((v) => [v.name, v.avatar])).toEqual([['Alex', 'https://img/U_ALEX.png']]);
});

test('poll times read as a 12 hour clock', () => {
  const twoPm = new Date(2026, 9, 29, 14, 0).getTime();
  expect(say(twoPm, 'day')).toBe('Thu 2:00 PM');
  expect(say(twoPm, 'date')).toBe('Thu Oct 29, 2:00 PM');
});

test('the owner can add a vote for someone and it says so', async () => {
  const [task, p] = await aPoll();
  await change(task, { poll: p.id, vote: { for: 'Ali Example', options: ['shawarma'] } });
  expect(p.votes['U_ALI']).toEqual([1]);
  expect(p.added_by).toEqual({ U_ALI: OWNER });
  expect(bot.text()).toContain("added Ali's vote for Shawarma");
  expect(JSON.stringify(bot.updates.at(-1))).toContain('Ali (added by Sam)');
  await change(task, { poll: p.id, vote: { for: 'Ali Example', remove: true } });
  expect('U_ALI' in p.votes).toBe(false);
  expect(p.added_by ?? {}).toEqual({});
});

test.each([
  ['Al', 'Pizza', 'matches 2 people'],
  ['Nobody Here', 'Pizza', 'Nobody in Slack is called'],
  ['Gone Person', 'Pizza', 'Nobody in Slack is called'],
  ['Ali Example', 'Burgers', 'is not one of the options'],
])('a vote for someone unclear is refused, not guessed: %s %s', async (who, option, problem) => {
  const [task, p] = await aPoll();
  const it = await change(task, { poll: p.id, vote: { for: who, options: [option] } });
  expect(p.votes).toEqual({});
  expect(bot.text()).toContain(problem);
  expect(it?.state).toBe('refused');
  expect(it?.note).toContain(problem);
});

test('a later message about a poll brings the poll instructions', async () => {
  const [, p] = await aPoll();
  const [task] = await tagged();
  const sent: string[] = [];
  spyOn(t3, 'send').mockImplementation((_tid, msg) => {
    sent.push(msg);
    return Promise.resolve({ ok: true });
  });
  await tasks.followUp(task, '<@BCOMPANION> add a vote from Ali on Fatto', null, '70.9', 'thread');
  await tasks.followUp(task, '<@BCOMPANION> thanks!', null, '71.0', 'thread');
  await settled();
  expect(sent[0]).toContain('"type": "poll_change"');
  expect(sent[0]).toContain(p.id);
  expect(sent[1]).not.toContain('poll_change');
});

test('moving the closing time updates the whole message', async () => {
  const [, p] = await aPoll();
  const later = new Date(2030, 0, 3, 14, 30).getTime();
  await take({ type: 'poll', poll: p.id, closes: later });
  const shown = JSON.stringify(bot.updates.at(-1)?.['blocks']);
  expect(shown).toContain('**Where?** · closes Thu 2:30 PM');
  expect(shown).toContain('Team lunch on Thursday!');
  expect(shown.split('closes').length - 1).toBe(1);
});

// An ask that comes to nothing says why, to the hub (which shows it): never a silent no-op.
const outcomeOf = (ask: HubAsk) => asks.take(`hub:ask:${++n}`, ask);

test('an ask for a case that is not there, or has no copy, is refused with the reason', async () => {
  expect(await outcomeOf({ type: 'remirror', task: 'nope' })).toEqual({
    ok: false,
    reason: 'That case is not there any more.',
  });
  const [task] = await started('Announce it', '', true); // the owner’s own task: not a case
  expect(await outcomeOf({ type: 'remirror', task: keyOf(task) })).toEqual({
    ok: false,
    reason: 'Only a case has a copy in your DM.',
  });
});

test('an errand has no copy to copy again: refused with why, and nothing is posted', async () => {
  const [task] = await started('Announce it', '', true);
  machine.setParty(task, 'errand', 'U_ALEX');
  machine.openCase(task, 'errand', { ch: 'D_OWNER', ts: '9.1' });
  const before = bot.messages.length;
  const notes = () => COMP.db.select().from(events).where(eq(events.title, 'Case not copied again')).all().length;
  const noted = notes();
  const outcome = await outcomeOf({ type: 'remirror', task: keyOf(task) });
  expect(outcome.ok).toBe(false);
  expect(JSON.stringify(outcome)).toContain('answered in the sender');
  expect(bot.messages).toHaveLength(before);
  expect(notes()).toBe(noted + 1); // and the activity says it too
});

test('a settled task that is no longer in memory is read on demand: its ask is refused with the reason, not as gone', async () => {
  const [task] = await started('Announce it', '', true);
  ended(task);
  task.start = stamp(Date.now() - 5 * DAY_MS);
  task.ended = task.start;
  store.save();
  store.reload();
  expect(keyOf(task) in state.tasks).toBe(false);
  const copy = await outcomeOf({ type: 'remirror', task: keyOf(task) });
  expect(JSON.stringify(copy)).toContain('Only a case');
  const stopped = await outcomeOf({ type: 'stop', task: keyOf(task) });
  expect(JSON.stringify(stopped)).toContain('not running');
});

test('stop says when it did nothing, and a decision that is gone says so', async () => {
  expect(await outcomeOf({ type: 'stop', task: 'nope' })).toEqual({
    ok: false,
    reason: 'That task is not there any more.',
  });
  const [task] = await started('Announce it', '', true);
  ended(task);
  expect(await outcomeOf({ type: 'stop', task: keyOf(task) })).toEqual({
    ok: false,
    reason: 'That task is not running.',
  });
  const decision = await outcomeOf({ type: 'decide', decision: 'item|nope|1', approve: true });
  expect(decision.ok).toBe(false);
  expect(JSON.stringify(decision)).toContain('no longer waiting');
  expect(await outcomeOf({ type: 'change', decision: 'item|nope|1', text: 'shorter' })).toMatchObject({ ok: false });
});

test('a poll the companion does not know, and a test on an app it does not run, are refused with the reason', async () => {
  const poll = await outcomeOf({ type: 'poll', poll: 'p404', close: true });
  expect(poll.ok).toBe(false);
  expect(JSON.stringify(poll)).toContain('there is no poll');
  const test = await outcomeOf({ type: 'test', app: 'signal' });
  expect(test.ok).toBe(false);
  expect(JSON.stringify(test)).toContain('does not run signal');
});
