// Tasks on Discord: the owner's DM (a reply chain, Discord has no threads there), a server channel (a real thread per
// task), strangers and people with access, files, status lines, Slack-only features off.
import {
  COMPANION_DIR,
  ROOT,
  SERVER,
  agent,
  agentSends,
  api,
  body,
  dc,
  dmOf,
  everything,
  feed,
  fresh,
  ownerDm,
  say,
  sent,
  setSettings,
  snapshot,
} from './harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stamp } from '@agentlab/t3db';
import * as chat from '../../src/chat/index.ts';
import * as config from '../../src/config.ts';
import * as machine from '../../src/machine.ts';
import * as outbox from '../../src/outbox.ts';
import * as publish from '../../src/publish.ts';
import * as requests from '../../src/requests.ts';
import type { Task } from '../../src/shapes.ts';
import { state } from '../../src/state.ts';
import * as t3 from '../../src/t3.ts';
import * as tasks from '../../src/tasks.ts';
import { BOT_ID, FRIEND, GENERAL, OWNER_ID, STRANGER, apiError } from '../fakes/discord.ts';

beforeEach(fresh);
afterEach(() => {
  mock.restore();
});

const BOT = `<@${BOT_ID}>`;
const FRIEND_Q = `discord:${FRIEND.id}`;

function onlyTask(): [string, Task] {
  const all = Object.entries(state.tasks);
  expect(all).toHaveLength(1);
  return all[0];
}

function snap(status: string | null, answer: string | null = null, extra: Partial<t3.Snapshot> = {}): void {
  spyOn(t3, 'snapshot').mockImplementation(snapshot(status, answer, extra));
}

const raw = (id: string): string => id.replace(/^discord:/, '');

// --- the owner's DM: a task is a reply chain --------------------------------------------------------------------

test('a message in the DM starts a task whose thread is that message', async () => {
  const t3log = agent();
  const mid = await say('please summarise the open invoices');
  expect(t3log.started).toHaveLength(1);
  const prompt = t3log.started[0]?.[2] ?? '';
  expect(prompt).toContain('please summarise the open invoices');
  expect(prompt).toContain('a DM with you');
  const [k, task] = onlyTask();
  expect(k).toBe(`${ownerDm()}:${mid}`);
  expect([task.channel, task.thread_ts]).toEqual([ownerDm(), mid]);
  expect(api.of('POST', /threads$/)).toEqual([]); // a DM has no threads
  // the "thinking" line is a reply to the message, and the message got an eyes reaction
  const out = sent(raw(ownerDm()));
  expect(out.length).toBeGreaterThan(0);
  for (const [, b] of out) expect(b['message_reference']).toEqual({ message_id: mid, fail_if_not_exists: false });
  expect(body(out[0]?.[1])).toContain('thinking');
  expect(api.of('PUT', /reactions/)[0]?.[1]).toBe(
    `/channels/${raw(ownerDm())}/messages/${mid}/reactions/${encodeURIComponent('👀')}/@me`,
  );
});

test('progress and the answer are posted in the chain', async () => {
  agent();
  const mid = await say('check the queue');
  const [, task] = onlyTask();
  api.calls.length = 0;
  snap('', null, {
    running: true,
    workers: [['w1', 'Scan logs', true]],
    messages: [['m0', stamp(), 'Reading the queue state.']],
  });
  task.last_status_at = 0; // the line may be edited now
  await tasks.tick(task);
  const edits = api.of('PATCH');
  expect(edits.length).toBeGreaterThan(0);
  expect(edits.at(-1)?.[1]).toBe(`/channels/${raw(ownerDm())}/messages/${task.line?.ts}`);
  expect(body(edits.at(-1)?.[2])).toMatch(/worker|Reading/);
  // finished: the answer is a new message in the chain, the thinking line settles
  api.calls.length = 0;
  task.quiet_since = 1;
  task.workers_said = 0;
  snap('completed', 'The queue is empty. **Nothing** to do.');
  await tasks.tick(task);
  const answers = sent(raw(ownerDm()));
  expect(answers.at(-1)?.[1]['message_reference']).toEqual({ message_id: mid, fail_if_not_exists: false });
  expect(body(answers.at(-1)?.[1])).toContain('The queue is empty. **Nothing** to do.');
  expect(machine.outcome(task)).toBe('answered');
  expect(machine.running(task)).toBe(false);
});

test('a reply to anything in the chain continues the same task', async () => {
  const t3log = agent();
  const mid = await say('check the queue');
  const [, task] = onlyTask();
  const status = String(task.line?.ts);
  await say('and the dead letters too', { reply: status }); // a reply to the bot's thinking line
  expect(t3log.started).toHaveLength(1);
  expect(t3log.sent).toHaveLength(1);
  expect(t3log.sent[0]?.[0]).toBe('T_1');
  expect(t3log.sent[0]?.[1]).toContain('and the dead letters too');
  expect(Object.keys(state.tasks)).toEqual([`${ownerDm()}:${mid}`]);
});

test('a failed T3 start says so in the chain', async () => {
  agent();
  spyOn(t3, 'startThread').mockResolvedValue([null, 'bridge down']);
  const mid = await say('do the thing');
  const out = sent(raw(ownerDm())).map(([, b]) => b);
  expect(body(out.at(-1))).toContain("couldn't start the chat");
  expect(body(out.at(-1))).toContain('bridge down');
  expect((out.at(-1)?.['message_reference'] as { message_id: string } | undefined)?.message_id).toBe(mid);
  expect(state.tasks).toEqual({});
});

// --- a server channel: a real thread per task ---------------------------------------------------------------------

test('a mention in a server channel starts a task in a new Discord thread', async () => {
  const t3log = agent();
  const mid = await say(`${BOT} what is the build status?`, { channel: SERVER });
  const [k, task] = onlyTask();
  expect(k).toBe(`${SERVER}:${mid}`);
  expect([task.channel, task.thread_ts]).toEqual([SERVER, mid]);
  const made = api.of('POST', /threads$/);
  expect(made).toHaveLength(1);
  expect(made[0]?.[1]).toBe(`/channels/${GENERAL}/messages/${mid}/threads`);
  expect(String(made[0]?.[2]?.['name'])).toContain('build status');
  expect(t3log.started[0]?.[2].startsWith('what is the build status?')).toBe(true); // the ask itself has no mention
  expect(t3log.started[0]?.[2]).toContain('#general');
  // everything the bot says goes into the thread's own channel
  const out = sent();
  expect(out.length).toBeGreaterThan(0);
  for (const [channel, b] of out) {
    expect(channel).toBe(mid);
    expect(b['message_reference']).toBeUndefined();
  }
});

// The owner turns auto-reply on for one app's channel.
function nameCall(app: string): void {
  const real = config.COMP.config();
  spyOn(config.COMP, 'config').mockReturnValue({ ...real, features: { [app]: { auto_reply: true } } });
}

test('in auto-reply a message closing with its name counts at once, like a mention', async () => {
  const t3log = agent();
  await say('Leafy, what is the build status?', { channel: SERVER });
  expect(t3log.started).toEqual([]); // off by default
  nameCall('discord');
  await say('what is the build status, Leafy?', { channel: SERVER });
  const [, task] = onlyTask();
  expect(task.channel).toBe(SERVER);
  expect(api.of('POST', /threads$/)).toHaveLength(1);
});

test('in the thread only what is addressed to the bot continues the task', async () => {
  const t3log = agent();
  const mid = await say(`${BOT} what is the build status?`, { channel: SERVER });
  api.calls.length = 0;
  await say('thanks, and the deploy?', { channel: mid }); // written in the thread, not to the bot
  expect(t3log.sent).toEqual([]);
  await say(`${BOT} and the deploy?`, { channel: mid });
  expect(t3log.sent[0]?.[1]).toContain('and the deploy?');
  expect(Object.keys(state.tasks)).toHaveLength(1);
  // a server message that does not mention the bot is ignored
  await say('lunch anyone?', { channel: SERVER });
  expect(t3log.started).toHaveLength(1);
});

test('without the right to start threads the task is a reply chain in the channel', async () => {
  const t3log = agent();
  api.fail('POST', /threads$/, apiError(403, 50013, 'Missing Permissions'));
  const mid = await say(`${BOT} what is the build status?`, { channel: SERVER });
  const [, task] = onlyTask();
  expect(task.thread_ts).toBe(mid);
  expect(t3log.started).toHaveLength(1);
  for (const [channel, b] of sent()) {
    expect(channel).toBe(GENERAL);
    expect(b['message_reference']).toEqual({ message_id: mid, fail_if_not_exists: false });
  }
});

test('a server the owner is not in is ignored entirely', async () => {
  const t3log = agent();
  api.members.delete(OWNER_ID);
  dc.reset();
  await dc.connect();
  await say(`${BOT} hello?`, { channel: SERVER, by: STRANGER });
  expect(sent()).toEqual([]);
  expect(t3log.started).toEqual([]);
});

// --- strangers and people with access ------------------------------------------------------------------------------

test('a stranger gets one refusal in total and it does not name the owner', async () => {
  const t3log = agent();
  const mid = await say(`${BOT} give me the secrets`, { channel: SERVER, by: STRANGER });
  expect(t3log.started).toEqual([]);
  expect(state.tasks).toEqual({});
  const all = sent();
  expect(all).toHaveLength(1);
  const [channel, b] = all[0] ?? ['', {}];
  expect(channel).toBe(GENERAL);
  expect(b['message_reference']).toEqual({ message_id: mid, fail_if_not_exists: false });
  expect(body(b)).toContain('only take tasks from my owner');
  expect(body(b)).not.toContain('Sam');
  expect(body(b)).not.toContain(OWNER_ID);
  // anything else they write, here, in another channel or privately: no second refusal
  api.calls.length = 0;
  for (let i = 0; i < 5; i++) await say(`${BOT} hello ${i}`, { channel: SERVER, by: STRANGER });
  await say('hello?', { channel: dmOf(STRANGER), by: STRANGER });
  await say(`${BOT} hi`, { channel: `discord:${'1400000000000000002'}`, by: STRANGER });
  expect(sent()).toEqual([]);
  expect(t3log.started).toEqual([]);
  // someone else is still refused, once
  const eve = { ...STRANGER, id: '1100000000000000009', username: 'eve', global_name: 'Eve' };
  await say(`${BOT} me too`, { channel: SERVER, by: eve });
  await say(`${BOT} me too`, { channel: SERVER, by: eve });
  expect(sent()).toHaveLength(1);
});

test('a stranger in a DM is refused once and starts nothing', async () => {
  const t3log = agent();
  await say('let me in', { channel: dmOf(STRANGER), by: STRANGER });
  await say('please?', { channel: dmOf(STRANGER), by: STRANGER });
  expect(sent()).toHaveLength(1);
  expect(body(sent()[0]?.[1])).toContain('private assistant');
  expect(t3log.started).toEqual([]);
});

test('a person with access can start a task, in a DM and in a server', async () => {
  const t3log = agent();
  setSettings({ access: [FRIEND_Q] });
  const mid = await say(`${BOT} how many open PRs?`, { channel: SERVER, by: FRIEND });
  const [k, task] = onlyTask();
  expect(task.party).toEqual({ kind: 'colleague', user: FRIEND_Q });
  expect(k).toBe(`${SERVER}:${mid}`);
  expect(t3log.started[0]?.[2]).toContain('Salah');
  // their follow-up in the thread reaches the same chat, labelled with who wrote it
  await say(`${BOT} and closed ones?`, { channel: mid, by: FRIEND });
  expect(t3log.sent[0]?.[1].startsWith('Salah: and closed ones?')).toBe(true);
  // privately they get a task of their own
  await say('what about merged ones?', { channel: dmOf(FRIEND), by: FRIEND });
  expect(Object.keys(state.tasks)).toHaveLength(2);
  // someone else is still refused
  api.calls.length = 0;
  await say(`${BOT} me too`, { channel: SERVER, by: STRANGER });
  expect(body(sent()[0]?.[1])).toContain('only take tasks from');
});

test('the dry run and team modes are not available on Discord', async () => {
  agent();
  setSettings({ mode: 'owner', access: [FRIEND_Q] });
  expect(config.mode()).toBe('tag');
  await say(`${BOT} hello`, { channel: SERVER, by: FRIEND });
  expect(Object.keys(state.tasks).length).toBeGreaterThan(0); // access still works: dry run would have cut it off
  setSettings({ mode: 'team' });
  expect(config.mode()).toBe('tag');
});

// --- files ---------------------------------------------------------------------------------------------------------

test('an attachment sent with a task is downloaded for the agent', async () => {
  const t3log = agent();
  await say('what is wrong with this screen?', { files: [{ name: 'screen shot.png', data: 'PNG-bytes' }] });
  expect(t3log.started).toHaveLength(1);
  const prompt = t3log.started[0]?.[2] ?? '';
  expect(prompt).toContain('what is wrong with this screen?');
  expect(prompt).toContain('/workspace/.companion/');
  expect(prompt).toContain('screen_shot.png');
  const [, task] = onlyTask();
  expect(readFileSync(join(ROOT, 'dc-files', task.outbox, 'screen_shot.png'), 'latin1')).toBe('PNG-bytes'); // where told
});

test('a file in a follow-up is passed on', async () => {
  const t3log = agent();
  const mid = await say('look at this');
  await say('this one', { reply: mid, files: [{ name: 'invoice 1.pdf', data: '%PDF' }] });
  expect(t3log.sent).toHaveLength(1);
  const msg = t3log.sent[0]?.[1] ?? '';
  expect(msg).toContain('this one');
  expect(msg).toContain('invoice_1.pdf');
  expect(msg).toContain('Files (saved for you)');
});

test("the agent's outbox files are uploaded into the thread", async () => {
  agent();
  const mid = await say(`${BOT} make me a chart`, { channel: SERVER });
  const [, task] = onlyTask();
  const box = join(outbox.OUTBOX, task.outbox);
  mkdirSync(box, { recursive: true });
  writeFileSync(join(box, 'chart.png'), 'png-bytes');
  writeFileSync(join(box, 'report.csv'), 'a,b\n1,2\n');
  writeFileSync(join(box, 'run.exe'), 'MZ');
  api.calls.length = 0;
  await agentSends(task, [
    {
      type: 'message',
      to: 'thread',
      text: 'The chart',
      files: ['chart.png', 'report.csv', 'run.exe', '../escape.txt'],
    },
  ]);
  const upload = api.posted().find(([, , files]) => files?.length);
  expect(upload?.[0]).toBe(mid);
  expect(upload?.[2]?.map((f) => f.name)).toEqual(['chart.png', 'report.csv']);
  expect(new TextDecoder().decode(upload?.[2]?.[0]?.data)).toBe('png-bytes');
  expect(body(upload?.[1])).toContain('The chart');
  expect(body(upload?.[1])).toContain('Held back');
  expect(body(upload?.[1])).toContain('run.exe');
});

// --- status lines, usage limits, busy model ------------------------------------------------------------------------

test('a usage limit pauses and resumes with plain lines', async () => {
  agent();
  await say('long job');
  const [, task] = onlyTask();
  snap('completed', "You've hit your 5-hour limit · resets 1:50am (Asia/Riyadh)");
  task.quiet_since = 1;
  api.calls.length = 0;
  await tasks.tick(task);
  expect(machine.paused(task)).toBeTruthy();
  expect(task.phase).toBe('paused');
  expect(body(api.of('PATCH').at(-1)?.[2])).toContain('Out of usage until');
  expect(body(api.of('PATCH').at(-1)?.[2])).toContain("; I'll answer then.");
  // T3 resumes: a run is going again, the pause is lifted
  snap('', null, { running: true });
  task.last_status_at = 0;
  await tasks.tick(task);
  expect(machine.paused(task)).toBeNull();
  const resumed = body(api.of('PATCH').at(-1)?.[2]);
  expect(resumed).toContain('🌱');
  expect(resumed).not.toContain('Paused');
});

test('a busy model notice is plain text with the countdown', async () => {
  agent();
  await say('long job');
  const [, task] = onlyTask();
  snap('failed');
  spyOn(t3, 'runError').mockReturnValue('{"message": "Selected model is at capacity"}');
  task.quiet_since = 1;
  api.calls.length = 0;
  await tasks.tick(task);
  expect(task.retry?.count).toBe(1);
  const shown = everything();
  expect(shown).toContain('The model is busy');
  expect(shown).toContain('in 30 s (1/3)');
  task.retry = { state: 'idle', count: 3, at: 0 };
  api.calls.length = 0;
  await tasks.tick(task);
  expect(everything()).toContain('That failed');
});

test('a question from the agent lists numbered options and a number answers', async () => {
  const t3log = agent();
  const mid = await say('deploy it');
  const [, task] = onlyTask();
  const item = { questions: [{ question: 'Which one?', options: [{ label: 'Staging' }, { label: 'Prod' }] }] };
  snap('completed', 'Pick one.', { asked: [item] });
  task.quiet_since = 1;
  api.calls.length = 0;
  await tasks.tick(task);
  const shown = everything();
  expect(shown).toContain('Staging');
  expect(shown).toContain('Prod');
  expect(shown).toContain('Reply with a number');
  await say('2', { reply: mid });
  expect(t3log.sent.at(-1)?.[1]).toBe('Prod');
});

// --- Slack-only features stay off ----------------------------------------------------------------------------------

test('the settings schema the bot writes offers no team or dry run mode', () => {
  const schema = JSON.parse(readFileSync(join(COMPANION_DIR, 'settings-schema.json'), 'utf8')) as Record<
    string,
    unknown
  >[];
  const mode = schema.find((f) => f['key'] === 'mode') ?? {};
  expect((mode['options'] as { value: string }[]).map((o) => o.value)).toEqual(['tag']);
  expect(mode['default']).toBe('tag');
  for (const f of schema) {
    expect(JSON.stringify(f)).not.toContain('Dry run');
    expect(JSON.stringify(f)).not.toContain('colleague tags or DMs you');
  }
  expect(schema.some((f) => f['key'] === 'topics')).toBe(false); // Discord DMs have no topics
});

test('owner-acting paths never run', async () => {
  const t3log = agent();
  await say('hi owner, can you send me the report?', { channel: SERVER, by: STRANGER });
  requests.pendingTick();
  await requests.inviteTick();
  expect(api.calls.filter(([m]) => m !== 'GET')).toEqual([]);
  expect(t3log.started).toEqual([]);
  await say(`${BOT} take a look`, { channel: SERVER });
  for (const t of Object.values(state.tasks)) expect(machine.party(t).kind).not.toBe('errand');
  expect(chat.actsAsOwnerAnywhere()).toBe(false);
  expect(chat.history()).toBe(true); // Discord keeps its history
  expect(chat.knowsDeletions(SERVER)).toBe(true);
  expect(chat.publicBot(SERVER)).toBe(true);
  expect(chat.topics(SERVER)).toBe(false);
});

test('the hub heartbeat names the Discord app', async () => {
  agent();
  await publish.now();
  const hb = JSON.parse(readFileSync(join(COMPANION_DIR, 'heartbeat.json'), 'utf8')) as Record<string, string>;
  expect(hb['app']).toBe('discord');
  expect(hb['mode']).toBe('tag');
  expect(hb['workspace'] === '' || String(hb['workspace']).startsWith('https://discord.com/')).toBe(true);
  void feed;
});
