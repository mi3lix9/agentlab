import {
  OWNER,
  bot,
  click,
  fresh,
  press,
  receive,
  setSettings,
  t3Quiet,
  user,
} from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  VACATION_BATCH_MAX_MS,
  VACATION_FOLLOW_UP_MS,
  VACATION_GREETING_WAIT_MS,
  VACATION_MARKER,
  VACATION_REPLY_GAP_MS,
  VACATION_SETTLE_MS,
} from '@agentlab/core/vacation-rules';
import { COMPANION_APP } from '@agentlab/platform/chat/slack/fake';
import { COMP, config, log } from '#tests/backend/support/companion/env.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { chat, slack } from '#backend/src/features/channels/index.ts';
import { briefs } from '#backend/src/features/briefs/index.ts';
import { threadCase } from '#backend/src/features/cases/index.ts';
import { outbox } from '#backend/src/features/outbox/index.ts';
import { routing } from '#backend/src/features/companions/index.ts';
import { CompanionsSettingsService } from '#backend/src/features/companions/settings.service.ts';
import { useService } from '#backend/src/core/companion-runtime.ts';
import * as requests from '#backend/src/features/cases/utils/requests.ts';
import * as errands from '#backend/src/features/cases/utils/errands.ts';
import * as vacation from '#backend/src/features/cases/utils/vacation.ts';
import * as digest from '#backend/src/features/cases/utils/vacation-digest.ts';
import * as reply from '#backend/src/features/cases/utils/vacation-reply.ts';
import { withFileMarkers } from '#backend/src/features/cases/utils/vacation-files.ts';
import {
  decisions,
  jobs,
  key,
  keyOf,
  ledger,
  machine,
  settled,
  state,
  tasking as tasks,
  type Json,
  type Task,
} from '#backend/src/features/tasks/index.ts';
import { reviewing as reviews } from '#backend/src/features/reviews/index.ts';
import { agentSends, knowName } from '#tests/backend/support/companion/helpers-decisions.ts';
import { aSnapshot, aTask, snapshot } from '#tests/backend/support/companion/helpers-tasks.ts';
import { events as eventsTable, messages as messagesTable } from '@agentlab/platform/companion/tables';
import { epochMs, stamp } from '@agentlab/platform/utils/time';

const PICKED = 'C_TECH'; // a channel the companion is in
const IN_AN_HOUR = () => new Date(Date.now() + 3_600_000).toISOString();
let prompts: string[] = [];

function on(over: Json = {}): void {
  setSettings({ vacation: true, ...over });
}

beforeEach(async () => {
  mock.restore();
  await fresh();
  delete state.vacation;
  decisions.reset();
  COMP.db.delete(eventsTable).run();
  COMP.db.delete(messagesTable).run();
  await knowName(OWNER);
  await knowName('U_ALI');
  vacation.forgetThreads();
  prompts = [];
  user.rootUser = 'U_NOBODY'; // the person is in no thread, unless a test says so
  spyOn(t3, 'startThread').mockImplementation((_project, _title, prompt, _key, tier) => {
    prompts.push(prompt);
    startedOn.push(String(tier));
    return Promise.resolve(['T_VAC', '']);
  });
  startedOn = [];
  advised = [];
  advice = [];
  shownImages = [];
  answers = [];
  limits = [];
  failures = [];
  looked = [];
  firstLooks = [];
  firstLimits = [];
  // the first look (the quick tier) says "not trivial" unless the test queued another answer or a usage limit
  // the check of a draft: clean unless the test queued another answer, a usage limit or a failure
  spyOn(t3, 'triage').mockImplementation((prompt, model, effort, images) => {
    if (prompt.includes('Is this trivial')) {
      looked.push([prompt, effort]);
      const limited = firstLimits.shift();
      if (limited) return Promise.resolve({ ok: false, text: '', error: 'usage limit', limited });
      return Promise.resolve({ ok: true, text: firstLooks.shift() ?? '{"trivial": false}', error: '' });
    }
    advised.push(prompt);
    advice.push([model, effort]);
    shownImages.push([...(images ?? [])]);
    const limited = limits.shift();
    if (limited) return Promise.resolve({ ok: false, text: '', error: 'usage limit', limited });
    const failure = failures.shift();
    if (failure) return Promise.resolve({ ok: false, text: '', error: failure, away: true });
    return Promise.resolve({ ok: true, text: answers.shift() ?? verdict('clean'), error: '' });
  });
});

afterEach(() => {
  vacation.stopSettling();
  config.retire(['vacation_places']); // an upgrade test's earlier allow-list must not turn channels off in the next test
});

let startedOn: string[] = []; // the tier each draft turn ran on
let looked: (string | undefined)[][] = []; // each first look: its prompt and effort
let firstLooks: string[] = [];
let firstLimits: { resetsAt: number | null }[] = [];
let advised: string[] = []; // each prompt the check was asked
let advice: (string | undefined)[][] = []; // its tier and effort
let shownImages: string[][] = []; // the image paths each check was given
let answers: string[] = [];
let limits: { resetsAt: number | null }[] = [];
let failures: string[] = [];

let n = 100;
const dm = (text: string, over: Json = {}): Json => ({
  channel: 'D_ALEX',
  channel_type: 'im',
  ts: `${(n += 1)}.0001`,
  user: 'U_ALEX',
  text,
  ...over,
});
const inChannel = (text: string, over: Json = {}): Json => ({
  channel: PICKED,
  channel_type: 'channel',
  ts: `${(n += 1)}.0002`,
  user: 'U_ALEX',
  text,
  ...over,
});

const hear = (ev: Json): Promise<void> => receive(routing.route, ev, false);
const pending = (): string[] => Object.keys(reply.record().pending);
const events = (kind: string) =>
  COMP.db
    .select()
    .from(eventsTable)
    .all()
    .filter((e) => e.kind === kind);

// The conversations that went quiet are handled, as the pass does every few seconds.
async function settle(): Promise<void> {
  for (const p of Object.values(reply.record().pending)) p.last = 0;
  vacation.tick();
  await settled();
}

function theTask(): Task {
  const task = Object.values(state.tasks).find(reply.isVacation);
  if (!task) throw new Error('no vacation task was started');
  return task;
}

const sentTo = (channel: string): Json[] => bot.messages.filter((m) => m.channel === channel);
// what went to people (the record of Sent): the notices to the owner are recorded too, and read apart
const toPeople = () =>
  COMP.db
    .select()
    .from(messagesTable)
    .all()
    .filter((m) => m.source !== 'notice');

// --- scope ----------------------------------------------------------------------------------------------------------

test('a direct message, a group message and a mention in a picked channel are taken in', async () => {
  on();
  await hear(dm('are you around?'));
  await hear(dm('who has the keys?', { channel: 'G_GROUP', channel_type: 'mpim', user: 'U_ALI' }));
  await hear(inChannel(`<@${OWNER}> can you review?`, { user: 'U_ALI' }));
  expect(pending()).toHaveLength(3);
});

test('a reply to the person in a thread they wrote in is taken in; one in a thread they are not in is not', async () => {
  on();
  user.rootUser = OWNER;
  await hear(inChannel('and the second one?', { thread_ts: '50.0001' }));
  expect(pending()).toHaveLength(1);
  vacation.forgetThreads();
  user.rootUser = 'U_NOBODY';
  await hear(inChannel('and the third one?', { thread_ts: '60.0001' }));
  expect(pending()).toHaveLength(1);
});

test('a reply in a thread whose first message named the person is taken in, though they never wrote there', async () => {
  on();
  user.rootUser = 'U_ALI';
  user.rootText = `<@${OWNER}> can you schedule these?`;
  await hear(inChannel('any update?', { user: 'U_ALI', thread_ts: '70.0001' }));
  expect(pending()).toHaveLength(1);
});

test('a reply in a thread where the companion already answered for the person is taken in', async () => {
  on();
  user.rootUser = 'U_ALI';
  user.rootText = `${VACATION_MARKER} On Sam's behalf: all done`;
  await hear(inChannel('show me proof', { user: 'U_ALI', thread_ts: '80.0001' }));
  expect(pending()).toHaveLength(1);
});

test('a plain channel message, a bot, the person themselves and an @here are not', async () => {
  on();
  await hear(inChannel('lunch?'));
  await hear(inChannel('<!here> standup', { user: 'U_ALI' }));
  await hear(dm('automated hello', { bot_id: 'B1' }));
  await hear(dm('I wrote this', { user: OWNER }));
  expect(pending()).toEqual([]);
  expect(events('vacation_skipped')).toEqual([]);
});

// --- a post to the team ------------------------------------------------------------------------------------------------

const ROUTES = 'Sam Ops (<@U0000000001>): operations: tree records, stakeholders, landowner fixes';
const onTeam = (over: Json = {}): void => {
  on({ vacation_channels: [PICKED], vacation_routes: ROUTES, vacation_team: ['U_ALI'], ...over });
};

test('a top-level post in a team channel is taken in whether or not it names anyone; a reply in a thread and another channel are not', async () => {
  onTeam();
  await hear(inChannel('Hi team, could you update these records?', { ts: '1001.0002' }));
  await hear(inChannel('<@U_ALI> could you look at the banner?', { ts: '1002.0002' }));
  expect(pending()).toHaveLength(1); // one person in one channel outside a thread is one conversation
  expect(Object.values(reply.record().pending)[0]?.scope).toBe('team');
  await hear(inChannel('and the second one?', { thread_ts: '50.0001' })); // the person is in no such thread
  await hear(inChannel('Hi team, anyone?', { channel: 'C_ELSEWHERE', ts: '1003.0002' }));
  expect(pending()).toHaveLength(1);
});

test('a post that names the person is a mention, and one in a team channel they turned off is left alone', async () => {
  onTeam();
  await hear(inChannel(`<@${OWNER}> can you review?`, { user: 'U_ALI', ts: '1004.0002' }));
  expect(Object.values(reply.record().pending)[0]?.scope).toBe('mention');
  onTeam({ vacation_off: [PICKED] });
  await hear(inChannel('Hi team, could you update these records?', { ts: '1005.0002' }));
  expect(events('vacation_skipped')).toHaveLength(1);
  expect(events('vacation_skipped')[0]?.detail).toContain('a place you turned off');
  expect(events('vacation_skipped')[0]?.detail).toContain('"scope":"team"');
});

test('nothing in a team channel is taken in when none is picked', async () => {
  on();
  await hear(inChannel('Hi team, could you update these records?', { ts: '1006.0002' }));
  expect(pending()).toEqual([]);
});

test('a post to the team starts a case whose brief carries the routes, the dev team and the framing, and the reply goes in its thread', async () => {
  onTeam({ vacation_matters: 'Payments first.' });
  await knowName('U_ALI');
  await hear(inChannel('Hi team, could you update these records?', { ts: '1010.0002' }));
  await settle();
  const task = theTask();
  expect(looked[0]?.[0]).toContain('posted to the team');
  // the team watch may run its own prompt first
  const brief = prompts.find((p) => p.includes('could you update these records?')) ?? '';
  expect(brief).toContain('## A post to the team');
  expect(brief).toContain(ROUTES);
  expect(brief).toContain('Ali (<@U_ALI>)');
  expect(brief).toContain('Payments first.');
  expect(events('vacation_seen')[0]?.detail).toContain('"scope":"team"');
  expect(events('vacation_seen')[0]?.detail).toContain('a post to the team in');
  await draft(task, 'This is for <@U0000000001> (they handled the last records update): please update the records.', {
    to: 'Alex',
  });
  const there = sentTo(PICKED).filter((m) => JSON.stringify(m).includes('please update the records'));
  expect(there).toHaveLength(1);
  expect(there[0]?.['thread_ts']).toBe('1010.0002');
  expect(String(there[0]?.text).startsWith(VACATION_MARKER)).toBe(true);
  expect(events('vacation_sent')).toHaveLength(1);
});

test('a post to the team that asks nothing is left alone: no away note, no case', async () => {
  onTeam();
  firstLooks.push('{"trivial": true, "why": "thanks"}');
  await hear(inChannel('Thanks all, that fixed it', { ts: '1020.0002' }));
  await settle();
  expect(prompts.filter((p) => p.includes('Thanks all'))).toEqual([]); // the team watch's own run is another prompt
  expect(Object.values(state.tasks).filter(reply.isVacation)).toEqual([]);
  expect(sentTo(PICKED)).toEqual([]);
  expect(events('vacation_skipped')).toHaveLength(1);
  expect(events('vacation_skipped')[0]?.detail).toContain('nothing needed an answer');
});

test('a direct message to the person never gets the team framing', async () => {
  onTeam();
  await aMessageFromAlex();
  // the team watch may run its own prompt first
  const brief = prompts.find((p) => p.includes('are you around on Monday?')) ?? '';
  expect(brief).toContain('wrote to Sam');
  expect(brief).not.toContain('A post to the team');
});

// What an app that posts as a person looks like: the person's user, and an app that isn't the companion's.
const viaApp = (over: Json = {}): Json => ({
  bot_id: 'B_APP',
  app_id: 'A_THIRD_PARTY',
  bot_profile: { name: 'Some Assistant' },
  ...over,
});

test("a person's message sent through an app acting as them is taken in like their own", async () => {
  on();
  await hear(dm('are you around?', viaApp()));
  await hear(inChannel(`<@${OWNER}> can you review?`, viaApp({ user: 'U_ALI' })));
  expect(pending()).toHaveLength(2);
});

test("an app's message without a person, a bot user's and the companion's own are not taken in", async () => {
  on();
  await hear(dm('synced comment', viaApp({ user: 'U_INTEGRATION_BOT', app_id: 'A_INTEGRATION' })));
  await hear(dm('no user', viaApp({ user: undefined })));
  await hear(dm('its own reply', viaApp({ user: 'U_ALEX', bot_id: 'B_COMPANION', app_id: COMPANION_APP })));
  expect(pending()).toEqual([]);
  expect(events('vacation_skipped')).toEqual([]);
});

test("the owner's own message through an app answers what waited, and the companion's own owner-token post does not", async () => {
  on();
  await hear(dm('are you around?'));
  expect(pending()).toHaveLength(1);
  await hear(dm('its reply', viaApp({ user: OWNER, bot_id: 'B_COMPANION', app_id: COMPANION_APP })));
  expect(pending()).toHaveLength(1);
  await hear(dm('I am here', viaApp({ user: OWNER })));
  expect(pending()).toEqual([]);
});

test('what the companion recorded as its own owner-token post is never routed as the owner, whatever its app', async () => {
  on();
  reply.own('301.0001');
  const calls: string[] = [];
  spyOn(tasks, 'start').mockImplementation((...args) => {
    calls.push(String(args[3]));
    return Promise.resolve();
  });
  await receive(routing.route, dm('start the build', viaApp({ user: OWNER, ts: '301.0001' })), true);
  expect(calls).toEqual([]);
});

test('nothing is taken in while vacation mode is off', async () => {
  setSettings({ vacation: false });
  await hear(dm('are you around?'));
  expect(pending()).toEqual([]);
});

test('a message in a place the person turned off is noted as left alone and never answered', async () => {
  on({ vacation_off: [PICKED] });
  await hear(inChannel(`<@${OWNER}> can you review?`, { user: 'U_ALI' }));
  expect(pending()).toEqual([]);
  expect(events('vacation_skipped')).toHaveLength(1);
  expect(events('vacation_skipped')[0]?.detail).toContain('a place you turned off');
  on({ vacation_off: ['dms'] });
  await hear(dm('are you around?'));
  expect(pending()).toEqual([]);
  expect(events('vacation_skipped')).toHaveLength(2);
});

test('every place is on by default, a channel the companion joins later included, and turning one off leaves the rest', async () => {
  on();
  await hear(dm('are you around?'));
  await hear(inChannel(`<@${OWNER}> can you review?`, { user: 'U_ALI', channel: 'C_JOINED_LATER', ts: '5.0002' }));
  expect(pending()).toHaveLength(2);
  on({ vacation_off: [PICKED] });
  await hear(inChannel(`<@${OWNER}> and this?`, { user: 'U_ALI', channel: 'C_ANOTHER_NEW', ts: '6.0002' }));
  expect(pending()).toHaveLength(3);
  await hear(inChannel(`<@${OWNER}> and here?`, { user: 'U_ALI', ts: '7.0002' })); // PICKED is off
  expect(pending()).toHaveLength(3);
});

// the allow-list an earlier release saved becomes the places turned off, once, when the companion's channels are known
const lists = (...ids: [string, boolean][]) =>
  spyOn(chat, 'channels').mockReturnValue(
    ids.map(([id, member]) => ({ id, name: id.toLowerCase(), member, app: 'slack' })),
  );

test('an earlier allow-list becomes exclusions: the channels the companion is in that it lacked, saved once and the old list removed', () => {
  lists([PICKED, true], ['C_LEFT_OUT', true], ['C_NOT_IN', false]);
  config.setSettings({ vacation: true });
  // as an earlier release saved it (a key no setting names any more)
  useService(CompanionsSettingsService, (s) => s.set({ vacation_places: ['dms', PICKED] }, 'test'));
  // until the upgrade runs, the same conversion is what answers
  expect(reply.current().off).toEqual(['C_LEFT_OUT']);
  vacation.upgradePlaces();
  expect(config.setting('vacation_off')).toEqual(['C_LEFT_OUT']);
  expect(config.stored('vacation_places')).toBeUndefined();
  // a channel it joins afterwards is on, and the upgrade does not run again
  lists([PICKED, true], ['C_LEFT_OUT', true], ['C_JOINED_LATER', true]);
  vacation.upgradePlaces();
  expect(reply.current().off).toEqual(['C_LEFT_OUT']);
});

test('an earlier allow-list without direct messages turns them off; one that was never saved leaves everything on', () => {
  lists([PICKED, true]);
  useService(CompanionsSettingsService, (s) => s.set({ vacation_places: [PICKED] }, 'test'));
  vacation.upgradePlaces();
  expect(config.setting('vacation_off')).toEqual(['dms']);
  config.setSettings({ vacation_off: [] });
  vacation.upgradePlaces();
  expect(config.setting('vacation_off')).toEqual([]);
});

test('the upgrade waits for the channels to be known, and nothing is lost meanwhile', () => {
  lists();
  useService(CompanionsSettingsService, (s) => s.set({ vacation_places: ['dms'] }, 'test'));
  vacation.upgradePlaces();
  expect(config.stored('vacation_places')).toEqual(['dms']);
  expect(reply.current().off).toEqual([]);
});

test('the person writing in a conversation clears what waited there', async () => {
  on();
  await hear(dm('are you around?'));
  expect(pending()).toHaveLength(1);
  await hear(dm('yes, here', { user: OWNER }));
  expect(pending()).toEqual([]);
});

// --- the turn -------------------------------------------------------------------------------------------------------

async function aMessageFromAlex(text = 'are you around on Monday?'): Promise<Task> {
  await hear(dm(text));
  await settle();
  return theTask();
}

test('a message that went quiet starts one case, with the head card and Stop in the owner DM', async () => {
  on({ vacation_note: 'Back Monday. Urgent things go to Jo.' });
  const task = await aMessageFromAlex();
  expect(task.audit?.via).toBe('vacation mode');
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('Back Monday. Urgent things go to Jo.');
  expect(prompts[0]).toContain('are you around on Monday?');
  expect(bot.actions()).toContainEqual(['errand_stop']);
  expect(sentTo('D_OWNER').some((m) => JSON.stringify(m).includes('wrote to you'))).toBe(true);
  expect(events('vacation_seen')).toHaveLength(1);
});

test('the turn searches the persons own earlier words, and never puts another conversations name in the prompt', async () => {
  on();
  user.found = [
    { text: 'Usually I say: check the runbook first.', channel: { id: 'C_ELSEWHERE' } },
    { text: 'same conversation, skipped', channel: { id: 'D_ALEX_OWNER' } },
  ];
  await aMessageFromAlex('where is the runbook for deploys?');
  expect(user.searches[0]).toBe(`from:<@${OWNER}> in:<@U_ALEX>`);
  expect(user.searches.some((q) => q.startsWith(`from:<@${OWNER}> `) && q.includes('runbook'))).toBe(true);
  expect(prompts[0]).toContain('check the runbook first');
  expect(prompts[0]).not.toContain('C_ELSEWHERE');
  expect(prompts[0]).not.toContain('elsewhere');
});

test('a reply that finds no past words, or a failing search, still drafts', async () => {
  on();
  spyOn(user.search, 'messages').mockRejectedValue(new Error('missing_scope'));
  await aMessageFromAlex();
  expect(prompts).toHaveLength(1);
});

test('the person already answered: left alone, nothing started', async () => {
  on();
  spyOn(user.conversations, 'history').mockResolvedValue({
    ok: true,
    messages: [{ user: OWNER, ts: '9999999999.0001' }],
  });
  await hear(dm('are you around?'));
  await settle();
  expect(prompts).toEqual([]);
  expect(events('vacation_skipped')[0]?.detail).toContain('you already answered');
});

test('the person writes back before the message settles: left alone, and the trace says why', async () => {
  on();
  await hear(dm('yo, did you watch it yet?'));
  expect(pending()).toHaveLength(1);
  await hear(dm('not yet, tonight', { user: OWNER }));
  expect(pending()).toEqual([]);
  await settle();
  expect(prompts).toEqual([]);
  const skipped = events('vacation_skipped');
  expect(skipped).toHaveLength(1);
  expect(skipped[0]?.detail).toContain('you already answered');
  expect(skipped[0]?.detail).toContain('did you watch it yet?');
});

test('turned off before the turn starts: left alone', async () => {
  on();
  await hear(dm('are you around?'));
  setSettings({ vacation: false });
  await settle();
  expect(prompts).toEqual([]);
  expect(events('vacation_skipped')[0]?.detail).toContain('turned off');
});

// --- what the agent says --------------------------------------------------------------------------------------------

const say = (text: string, over: Json = {}): Json => ({ type: 'message', to: 'Alex', text, ...over });

// The agent hands in a draft; its check starts at once (a pass only picks up what waits: a retry, a reset).
async function draft(task: Task, text: string, over: Json = {}): Promise<void> {
  await agentSends(task, [say(text, over)]);
  await review();
}

async function review(): Promise<void> {
  vacation.tick();
  await settled();
}

const verdict = (v: string, extra: Json = {}): string => JSON.stringify({ verdict: v, why: 'because', ...extra });

test('a draft gets one quick check before anything goes; clean, it goes marked, and the person is told', async () => {
  on();
  const task = await aMessageFromAlex('can you confirm Monday?');
  await agentSends(task, [say('Back on Monday, I will answer then.', { details: 'only says they are away' })]);
  await review();
  expect(advised).toHaveLength(1);
  expect(advice[0]).toEqual(['quick', 'lowest']);
  expect(advised[0]).toContain('Back on Monday, I will answer then.');
  expect(advised[0]).toContain('can you confirm Monday?');
  expect(advised[0]).toContain('only says they are away');
  const out = sentTo('D_U_ALEX');
  expect(out).toHaveLength(1);
  expect(String(out[0]?.text).startsWith(`${VACATION_MARKER} On Sam's behalf while they're away:`)).toBe(true);
  expect(JSON.stringify(out[0])).toContain('Back on Monday, I will answer then.');
  const item = ledger.items(task).find((i) => i.kind === 'message');
  expect(item?.state).toBe('sent');
  expect(item?.history.some(([, , note]) => note.startsWith(reply.AUTO_NOTE))).toBe(true);
  expect(events('vacation_sent')).toHaveLength(1);
  // the reply is in Sent once, as it was posted (marker line and all), and belongs to its case
  const [record, ...others] = toPeople();
  expect(others).toEqual([]);
  expect(record).toMatchObject({ source: 'vacation', task: keyOf(task), to: chat.name('U_ALEX') });
  expect(record?.link).toContain('/archives/D_U_ALEX/p'); // the owner opens the exact reply from Sent
  expect(record?.text).toContain('Back on Monday, I will answer then.');
  expect(record?.text.startsWith(`${VACATION_MARKER} On Sam's behalf while they're away:`)).toBe(true);
  const told = JSON.stringify(sentTo('D_OWNER'));
  expect(told).toContain('Replied for you');
  expect(told).toContain('Check: cleared by the quick check');
  // the draft and what the check said stay in the case, with the tiers and the time it took
  expect(JSON.stringify(sentTo('D_OWNER'))).toContain('Check of the reply');
  const note = ledger.items(task).find((i) => i.kind === 'final')?.text ?? '';
  expect(note).toContain('Check of the reply');
  expect(note).toContain('check (quick tier): clean');
  expect(note).toContain('check: quick tier');
  expect(note).not.toContain('deep');
  expect(note).toMatch(/\*\*Took:\*\* \d+ s from their message to the reply/);
  expect(bot.actions()).not.toContainEqual(['reply_send', 'reply_skip']);
});

test('the check is unsure: the deep tier decides once, as the tiebreaker, and the draft goes unchanged when it clears it', async () => {
  on();
  const task = await aMessageFromAlex();
  answers.push(verdict('unsure'), verdict('clean'));
  await draft(task, 'Yes, the standup is at ten.', { safe: false });
  expect(advice).toEqual([
    ['quick', 'lowest'],
    ['deep', 'highest'],
  ]);
  expect(advised[0]).toContain('NOT sure');
  expect(advised[0]).toContain('borderline');
  expect(advised[1]).toContain('You are the tiebreaker');
  expect(advised[1]).not.toContain('"verdict": "unsure"');
  expect(JSON.stringify(sentTo('D_U_ALEX'))).toContain('Yes, the standup is at ten.');
  expect(JSON.stringify(sentTo('D_OWNER'))).toContain('cleared by the deep tier after an unsure quick check');
  const note = ledger.items(task).find((i) => i.kind === 'final')?.text ?? '';
  expect(note).toContain('check: quick tier, tiebreak: deep tier');
});

test('the deep tier is never asked when the quick check is sure, flagged either', async () => {
  on();
  const task = await aMessageFromAlex('can you pay the invoice?');
  answers.push(verdict('owner', { why: 'money' }));
  await draft(task, 'Yes, I will pay it.');
  expect(advice).toEqual([['quick', 'lowest']]);
  expect(waitingRow(task)).toBeDefined();
});

// --- what only the person may answer ----------------------------------------------------------------------------------

const HOLDING = "Sam is away until Dec 20. I've passed this to them and they'll get back to you.";
const DRAFT = 'Yes, go ahead and sign it.';
const waitingRow = (task: Task) => decisions.rows().find((r) => r.task === keyOf(task) && r.state === 'waiting');
// Where each conversation of the digest's period stands.
const standings = () => Object.values(reply.record().chats ?? {});

// A contract question the check flags: the sender got the holding reply, and the person is asked.
async function aContractQuestion(): Promise<Task> {
  on({ vacation_until: new Date(Date.UTC(2030, 11, 20, 12)).toISOString() });
  const task = await aMessageFromAlex('can you sign the contract?');
  answers.push(verdict('owner', { why: 'a contract only they can sign' }));
  await draft(task, DRAFT);
  return task;
}

test.each([
  ['a direct message', dm('can you sign the contract?')],
  ['a group message', dm('can you sign the contract?', { channel: 'G_GROUP', channel_type: 'mpim' })],
])('the card that asks the person says where the sender wrote as the first card did: in %s', async (words, ev) => {
  on({ vacation_until: new Date(Date.UTC(2030, 11, 20, 12)).toISOString() });
  await hear(ev);
  await settle();
  const task = theTask();
  answers.push(verdict('owner', { why: 'a contract only they can sign' }));
  await draft(task, DRAFT);
  const toOwner = sentTo('D_OWNER').map((m) => JSON.stringify(m));
  const first = toOwner.find((m) => m.includes('wrote'));
  const asks = toOwner.find((m) => m.includes('only you can give'));
  expect(first).toContain(`in ${words}`);
  expect(asks).toContain(`in ${words}`);
});

test('a matter only the person can answer: the sender gets a holding reply, the person is asked in Slack and Needs you', async () => {
  const task = await aContractQuestion();
  expect(advised).toHaveLength(1);
  // the sender: the holding reply, nothing of the matter or the draft
  const out = sentTo('D_U_ALEX');
  expect(out).toHaveLength(1);
  const body = JSON.stringify(out[0]);
  expect(body).toContain(HOLDING);
  expect(body).not.toContain('go ahead and sign');
  expect(String(out[0]?.text).startsWith(VACATION_MARKER)).toBe(true);
  expect(events('vacation_holding')).toHaveLength(1);
  expect(events('vacation_sent')).toEqual([]);
  // the digest counts the conversation once, waiting on the person, with the line Needs you shows
  expect(standings()).toEqual([
    { replied: false, quiet: false, open: { kind: 'held', line: 'Alex: a contract only they can sign' } },
  ]);
  // Slack: who, where, what was asked, the draft, why, and the three buttons
  const card = JSON.stringify(sentTo('D_OWNER').filter((m) => JSON.stringify(m).includes('only you can give')));
  expect(card).toContain('Alex');
  expect(card).toContain('in a direct message');
  expect(card).toContain('can you sign the contract?');
  expect(card).toContain('go ahead and sign it.');
  expect(card).toContain('a contract only they can sign');
  expect(card).toContain('Send as is');
  expect(card).toContain('Change it');
  expect(card).toContain("Don't reply");
  expect(bot.actions()).toContainEqual(['reply_send', 'reply_change', 'reply_skip']);
  // Needs you: the same item with the same actions
  const row = waitingRow(task);
  expect(row).toMatchObject({ kind: 'reply', yes: 'Send as is', no: "Don't reply", change: true });
  expect(row?.body).toContain('go ahead and sign it.');
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('awaiting_owner');
  // the case keeps the draft and what the check said; the person is pointed to it
  expect(ledger.items(task).some((i) => i.kind === 'final' && (i.text ?? '').includes('go ahead and sign it.'))).toBe(
    true,
  );
  expect(JSON.stringify(sentTo('D_OWNER'))).toContain('Your answer is needed for Alex');
  // a second message in that conversation is not asked again
  prompts = [];
  await hear(dm('hello?'));
  await settle();
  expect(prompts).toEqual([]);
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
});

test('Send as is in Slack sends the real reply in the same place, marked, and resolves Needs you too', async () => {
  const task = await aContractQuestion();
  await click('reply_send');
  const out = sentTo('D_U_ALEX');
  expect(out).toHaveLength(2);
  expect(String(out[1]?.text).startsWith(`${VACATION_MARKER} On Sam's behalf while they're away:`)).toBe(true);
  expect(JSON.stringify(out[1])).toContain(DRAFT);
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('sent');
  expect(events('vacation_sent')).toHaveLength(1);
  expect(waitingRow(task)).toBeUndefined();
  expect(standings()).toEqual([{ replied: true, quiet: false }]); // held, then answered: answered, no longer waiting
});

test('Send as is in Needs you sends the same reply and the Slack card is settled', async () => {
  const task = await aContractQuestion();
  const row = waitingRow(task);
  await decisions.answer(row?.id ?? '', true);
  await settled();
  expect(standings()).toEqual([{ replied: true, quiet: false }]);
  expect(JSON.stringify(sentTo('D_U_ALEX')[1])).toContain(DRAFT);
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('sent');
  expect(JSON.stringify(bot.updates)).toContain('Sent to Alex');
});

test("Don't reply in Slack sends nothing more, notes it, and clears Needs you", async () => {
  const task = await aContractQuestion();
  await click('reply_skip');
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('rejected');
  expect(events('vacation_skipped').some((e) => e.detail?.includes('you chose not to reply'))).toBe(true);
  expect(waitingRow(task)).toBeUndefined();
  expect(standings()).toEqual([{ replied: false, quiet: true }]); // declined: nothing waits on the person any more
});

test("Don't reply in Needs you does the same", async () => {
  const task = await aContractQuestion();
  await decisions.answer(waitingRow(task)?.id ?? '', false);
  await settled();
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('rejected');
});

const INSTRUCTION = 'Start on the work and tell them it is deployed.';

// What reaches the agent's chat in T3, through the real follow-up.
function toldAgent(): string[] {
  const told: string[] = [];
  t3Quiet();
  spyOn(t3, 'send').mockImplementation((_tid, msg) => {
    told.push(msg);
    return Promise.resolve({ ok: true });
  });
  return told;
}

const heldReply = (task: Task) => ledger.items(task).find((i) => i.kind === 'message');

// The owner writes in the case's thread, in their direct message with the companion.
async function ownerWrites(task: Task, text: string): Promise<void> {
  await receive(
    routing.route,
    { channel: 'D_OWNER', channel_type: 'im', ts: '900.0001', thread_ts: task.thread_ts, user: OWNER, text },
    false,
  );
  await settled();
}

test("Change it in Slack: it only asks; the owner's next message replaces the held draft and goes to the agent as an instruction", async () => {
  const task = await aContractQuestion();
  const told = toldAgent();
  bot.updates.length = 0;
  await click('reply_change');
  expect(JSON.stringify(sentTo('D_OWNER'))).toContain('what to change or do');
  expect(heldReply(task)?.state).toBe('awaiting_owner'); // the buttons still work
  expect(bot.updates).toEqual([]);
  expect(waitingRow(task)).toBeDefined();
  expect(told).toEqual([]); // the prompt alone tells the agent nothing
  await ownerWrites(task, INSTRUCTION);
  expect(told).toHaveLength(1);
  expect(told[0]).toContain(INSTRUCTION);
  expect(heldReply(task)?.state).toBe('replaced');
  expect(JSON.stringify(bot.updates.at(-1))).not.toContain('reply_send'); // the card lost its buttons
  expect(waitingRow(task)).toBeUndefined();
  expect(sentTo('D_U_ALEX')).toHaveLength(1); // only the holding reply: nothing goes until a new reply passes the rules
  // the agent's new reply is checked again, and is the only one held
  machine.retakeTurn(task, 'owner', 'thread');
  answers.push(verdict('owner', { why: 'it commits them' }));
  await draft(task, 'Done and deployed.');
  expect(advised).toHaveLength(2);
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(decisions.rows().filter((r) => r.task === keyOf(task) && r.state === 'waiting')).toHaveLength(1);
  expect(waitingRow(task)?.body).toContain('Done and deployed.');
  expect(JSON.stringify(sentTo('D_OWNER'))).toContain('the check says only you can decide it');
});

test('Change it, then no message: Send as is still works', async () => {
  const task = await aContractQuestion();
  await click('reply_change');
  await click('reply_send');
  expect(heldReply(task)?.state).toBe('sent');
  expect(sentTo('D_U_ALEX')).toHaveLength(2);
});

test("Change it, then no message: Don't reply still works", async () => {
  const task = await aContractQuestion();
  await click('reply_change');
  await click('reply_skip');
  expect(heldReply(task)?.state).toBe('rejected');
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
});

test('the owner typing in T3 while a reply is held replaces it, and the card loses its buttons', async () => {
  const task = await aContractQuestion();
  t3Quiet();
  expect(machine.running(task)).toBe(true); // the turn the sender's message started
  spyOn(t3, 'snapshot').mockImplementation(snapshot('', null, { running: true, typed: 'Start on the work' }));
  bot.updates.length = 0;
  await tasks.tick(task);
  expect(heldReply(task)?.state).toBe('replaced');
  expect(JSON.stringify(bot.updates.at(-1))).not.toContain('reply_send');
  expect(waitingRow(task)).toBeUndefined();
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(standings()).toEqual([{ replied: false, quiet: false }]); // the held draft is gone: a new one is being made
});

test('Change it in Needs you: the change goes to the agent as an instruction and nothing is sent', async () => {
  const task = await aContractQuestion();
  const told = toldAgent();
  await decisions.change(waitingRow(task)?.id ?? '', INSTRUCTION);
  await settled();
  expect(told).toHaveLength(1);
  expect(told[0]).toContain(INSTRUCTION);
  expect(told[0]).toContain('send it through the outbox as usual');
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('replaced');
  expect(waitingRow(task)).toBeUndefined();
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
});

// The held card as an earlier release posted it: its Change it button was called Edit.
async function pressOldEdit(): Promise<void> {
  for (const m of bot.messages) {
    for (const b of (m['blocks'] as Json[] | undefined) ?? []) {
      for (const e of (b['elements'] as Json[] | undefined) ?? []) {
        if (e['action_id'] === 'reply_change') e['action_id'] = 'reply_edit';
      }
    }
  }
  await click('reply_edit');
}

test('an old Edit button on a card posted before the upgrade works as Change it: it only asks', async () => {
  const task = await aContractQuestion();
  await pressOldEdit();
  expect(heldReply(task)?.state).toBe('awaiting_owner'); // it only asks, like Change it
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
});

test('a plain owner message while a draft is held is an instruction: it replaces the draft and never goes to the person', async () => {
  const task = await aContractQuestion();
  const told = toldAgent();
  bot.updates.length = 0;
  await ownerWrites(task, INSTRUCTION);
  expect(told).toHaveLength(1);
  expect(told[0]).toContain(INSTRUCTION);
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(heldReply(task)?.state).toBe('replaced');
  expect(JSON.stringify(bot.updates.at(-1))).not.toContain('reply_send');
  expect(waitingRow(task)).toBeUndefined();
});

test('a side question to the agent leaves the held draft waiting', async () => {
  const task = await aContractQuestion();
  toldAgent();
  await ownerWrites(task, 'status?');
  expect(heldReply(task)?.state).toBe('awaiting_owner');
});

const TYPED = 'OWNER-TYPED-WORDS-4417';
const PATHS: [string, (task: Task) => Promise<void>][] = [
  ['a plain message in the thread', (task) => ownerWrites(task, TYPED)],
  [
    'Change it, then a message in the thread',
    async (task) => {
      await click('reply_change');
      await ownerWrites(task, TYPED);
    },
  ],
  [
    'a change in Needs you',
    async (task) => {
      await decisions.change(waitingRow(task)?.id ?? '', TYPED);
      await settled();
    },
  ],
  [
    'the old Edit button, then a message in the thread',
    async (task) => {
      await pressOldEdit();
      await ownerWrites(task, TYPED);
    },
  ],
];

for (const [path, act] of PATHS) {
  test(`what the owner types (${path}) reaches the agent and never the person as written`, async () => {
    const task = await aContractQuestion();
    const told = toldAgent();
    await act(task);
    expect(told.some((m) => m.includes(TYPED))).toBe(true);
    expect(sentTo('D_U_ALEX')).toHaveLength(1); // only the holding reply
    expect(JSON.stringify(sentTo('D_U_ALEX'))).not.toContain(TYPED);
  });
}

// --- a reply the owner asked for is never held back by the rules that stop what goes without them ----------------------

const conversationOf = (task: Task): string =>
  reply.convKey(task.source_ch ?? '', task.source_thread ?? null, task.source_im ?? false);

// The owner told the agent in T3 to send something else, after the holding reply (counted against the gap) and a Don't reply.
async function afterDeclined(): Promise<Task> {
  const task = await aContractQuestion();
  await click('reply_skip');
  setSystemTime(new Date(Date.now() + 14 * 60_000));
  machine.retakeTurn(task, 't3', 't3');
  return task;
}

test("a reply the owner asked for in T3 goes, though the holding reply went 14 minutes ago and they said Don't reply", async () => {
  const task = await afterDeclined();
  expect(reply.record().replied[conversationOf(task)]).toBeGreaterThan(0);
  await draft(task, 'I will sign on Friday.');
  const out = sentTo('D_U_ALEX');
  expect(out).toHaveLength(2);
  expect(JSON.stringify(out[1])).toContain('I will sign on Friday.');
  expect(String(out[1]?.text).startsWith(VACATION_MARKER)).toBe(true);
  expect(
    ledger
      .items(task)
      .filter((i) => i.kind === 'message')
      .map((i) => i.state),
  ).toEqual(['rejected', 'sent']);
  expect(ledger.items(task).some((i) => i.state === 'refused')).toBe(false);
});

test('a reply the owner asked for goes even after vacation mode ended and from a sender who left the team', async () => {
  const task = await afterDeclined();
  setSettings({ vacation: false });
  spyOn(slack().client.users, 'info').mockResolvedValue({ ok: true, user: { deleted: true } });
  await draft(task, 'Friday works.');
  expect(sentTo('D_U_ALEX')).toHaveLength(2);
});

test('a reply the owner asked for still has its words checked: flagged, it waits for Send as is, with no second holding reply', async () => {
  const task = await afterDeclined();
  answers.push(verdict('owner', { why: 'it commits them' }));
  await draft(task, 'I will pay the invoice.');
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  const card = JSON.stringify(sentTo('D_OWNER').filter((m) => JSON.stringify(m).includes('You asked')));
  expect(card).toContain('I will pay the invoice.');
  expect(card).toContain('Send as is');
  await click('reply_send');
  expect(JSON.stringify(sentTo('D_U_ALEX')[1])).toContain('I will pay the invoice.');
});

test('the owner asks to approve a reply first: it goes up as a card in the thread and in Needs you, unchecked and unsent', async () => {
  const task = await afterDeclined();
  await draft(task, 'Friday works for me.', { approve: true });
  expect(advised).toHaveLength(1); // only the first draft was checked
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(bot.actions().at(-1)).toEqual(['reply_send', 'reply_change', 'reply_skip']);
  expect(waitingRow(task)).toMatchObject({ kind: 'reply', yes: 'Send as is', no: "Don't reply" });
  expect(waitingRow(task)?.body).toContain('Friday works for me.');
  await click('reply_send');
  expect(JSON.stringify(sentTo('D_U_ALEX')[1])).toContain('Friday works for me.');
});

test('a reply that goes by itself is still held by the gap, and waits for Send as is instead of a dead end', async () => {
  on();
  const task = await aMessageFromAlex();
  reply.record().replied[conversationOf(task)] = Date.now() - 60_000;
  await draft(task, 'Yes, the standup is at ten.');
  expect(sentTo('D_U_ALEX')).toEqual([]);
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('awaiting_owner');
  expect(waitingRow(task)).toMatchObject({ yes: 'Send as is' });
  expect(JSON.stringify(sentTo('D_OWNER'))).toContain('it answered this conversation a moment ago');
  await click('reply_send');
  expect(JSON.stringify(sentTo('D_U_ALEX'))).toContain('the standup is at ten.');
});

test('a tiebreaker that cannot settle it either: the person is asked, with the holding reply sent', async () => {
  on({ vacation_until: new Date(Date.UTC(2030, 11, 20, 12)).toISOString() });
  const task = await aMessageFromAlex();
  answers.push(verdict('unsure'), verdict('unsure', { why: 'cannot tell' }));
  await draft(task, 'Maybe.');
  expect(advice).toEqual([
    ['quick', 'lowest'],
    ['deep', 'highest'],
  ]);
  expect(JSON.stringify(sentTo('D_U_ALEX'))).toContain(HOLDING);
  expect(waitingRow(task)?.body).toContain('Maybe.');
  expect(events('vacation_holding')).toHaveLength(1);
});

test('words the code refuses are never cleared by a model: the person is asked, with no call made', async () => {
  on();
  const task = await aMessageFromAlex();
  await draft(task, 'See <#C0123ABC|secret-room> for details.');
  expect(advised).toEqual([]);
  expect(JSON.stringify(sentTo('D_U_ALEX'))).not.toContain('secret-room');
  expect(JSON.stringify(sentTo('D_U_ALEX'))).toContain("I've passed this to them");
  expect(waitingRow(task)).toBeDefined();
});

test('an answer with no verdict in it goes to the deep tier; no verdict there either asks the person', async () => {
  on();
  const task = await aMessageFromAlex();
  answers.push('Looks fine to me!', 'still no JSON');
  await draft(task, 'Fine.');
  expect(advice).toEqual([
    ['quick', 'lowest'],
    ['deep', 'highest'],
  ]);
  expect(JSON.stringify(sentTo('D_U_ALEX'))).toContain("I've passed this to them");
  expect(waitingRow(task)).toBeDefined();
});

test('merely not being sure is no reason to ask: an uncertain but harmless draft is sent once cleared', async () => {
  on();
  const task = await aMessageFromAlex('which room is the standup in?');
  await draft(task, 'I think it is the usual room; Sam will confirm when back.', {
    safe: false,
    details: 'not sure which room',
  });
  expect(advised[0]).toContain('NOT sure');
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(waitingRow(task)).toBeUndefined();
  expect(events('vacation_holding')).toEqual([]);
});

test('the check is told to decide clean, fix or owner, and that only a short list goes to the person', async () => {
  on();
  const task = await aMessageFromAlex('which room is the standup in?');
  await draft(task, 'Back Monday.');
  const p = advised[0] ?? '';
  expect(p).toContain('wants to be off the loop');
  expect(p).toContain('**clean**');
  expect(p).toContain('**fix**');
  expect(p).toContain('**owner**');
  expect(p).toContain("a claim nothing in the conversation, the note or the agent's notes backs");
  expect(p).toContain('a promise or plan Sam never made');
  expect(p).toContain("granting or changing anyone's access");
  expect(p).toContain("a commitment on Sam's behalf about money, a date, a contract or hiring");
  expect(p).toContain('anything legal or HR');
  expect(p).toContain('Not knowing, or missing information, is no reason to hold it back');
  expect(p).toContain('"verdict": "owner"');
  expect(p).toContain('"verdict": "fix"');
  expect(p).toContain('Unsure is never a reason to hold it back');
  expect(prompts[0]).toContain('do your best to get Alex a useful reply');
  expect(prompts[0]).toContain('Merely not being sure is no reason to hold back a reply');
});

test('out of usage: the sender is told a reply is on its way at once, the check waits for the reset, and the reply goes after', async () => {
  on();
  const task = await aMessageFromAlex();
  const reset = Date.now() + 3 * 3_600_000;
  limits.push({ resetsAt: reset });
  await draft(task, 'Back on Monday.');
  expect(advised).toHaveLength(1);
  const told = sentTo('D_U_ALEX');
  expect(told).toHaveLength(1);
  expect(JSON.stringify(told[0])).toContain('A reply is on its way');
  expect(JSON.stringify(told[0])).not.toContain('Back on Monday.');
  // what was told to the sender is in Sent too, with its link
  const [notice, ...others] = toPeople();
  expect(others).toEqual([]);
  expect(notice).toMatchObject({ source: 'vacation', task: keyOf(task), to: chat.name('U_ALEX') });
  expect(notice?.text).toContain('A reply is on its way');
  expect(notice?.link).toContain('/archives/D_U_ALEX/p');
  expect(events('vacation_failed')).toEqual([]);
  expect(Object.values(reply.record().reviews ?? {})[0]?.notBefore).toBe(reset + 60_000);
  expect(JSON.stringify(sentTo('D_OWNER'))).toContain('Out of usage');
  await review(); // not yet: no second call, no second note to the sender
  expect(advised).toHaveLength(1);
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  setSystemTime(new Date(reset + 61_000));
  await review();
  expect(advised).toHaveLength(2);
  const out = sentTo('D_U_ALEX');
  expect(out).toHaveLength(2);
  expect(JSON.stringify(out[1])).toContain('Back on Monday.'); // the holding note never blocks the real reply
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('sent');
});

test('a limit that names no reset is tried again later; a check the agent could not make is tried again, then the person is asked', async () => {
  on();
  const task = await aMessageFromAlex();
  limits.push({ resetsAt: null });
  await draft(task, 'Back Monday.');
  expect(Object.values(reply.record().reviews ?? {})[0]?.notBefore).toBeGreaterThan(Date.now() + 14 * 60_000);
  setSystemTime(new Date(Date.now() + 20 * 60_000));
  failures.push(...Array.from({ length: 8 }, () => 'the agent is away'));
  for (let i = 0; i < 8; i++) {
    setSystemTime(new Date(Date.now() + 60_000));
    await review();
  }
  expect(JSON.stringify(sentTo('D_U_ALEX'))).toContain("I've passed this to them and they'll get back to you.");
  expect(events('vacation_holding')).toHaveLength(1);
  expect(waitingRow(task)).toBeDefined();
});

test('nothing waits between steps: the check starts when the draft is handed in, with no pass in between', async () => {
  on();
  const task = await aMessageFromAlex('where is the runbook?');
  await agentSends(task, [say('The runbook is in the wiki.')]);
  await settled(); // no tick, no pass: the draft's own hand-in is all that ran
  expect(advised).toHaveLength(1);
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('sent');
  expect(Object.keys(reply.record().reviews ?? {})).toEqual([]);
  expect(Object.keys(reply.record().arrived ?? {})).toEqual([]); // answered: its arrival is no longer kept
});

test('the time from the message to the reply is logged and written in the case', async () => {
  on();
  const info = spyOn(log, 'info');
  const task = await aMessageFromAlex('where is the runbook?');
  setSystemTime(new Date(Date.now() + 42_000));
  await draft(task, 'The runbook is in the wiki.');
  const note = ledger.items(task).find((i) => i.kind === 'final')?.text ?? '';
  expect(note).toContain('**Took:** 42 s from their message to the reply');
  expect(info.mock.calls.some((c) => c[0] === 'vacation latency' && String(c[3]) === '42 s')).toBe(true);
});

test('a review survives a restart: the record carries it, and the same draft is not a second review', async () => {
  on();
  const task = await aMessageFromAlex();
  limits.push({ resetsAt: Date.now() + 3_600_000 });
  await draft(task, 'Back Monday.');
  const [k] = Object.keys(reply.record().reviews ?? {});
  expect(k).toBeDefined();
  const item = ledger.items(task).find((i) => i.kind === 'message');
  if (item) reply.begin(task, item); // the restart takes the received item up once more
  expect(Object.keys(reply.record().reviews ?? {})).toEqual([k ?? '']);
  expect(item?.state).toBe('received');
});

test('a message whose chat cannot start for the usage limit waits for the reset and is taken up again, never failing', async () => {
  on();
  const reset = Date.now() + 2 * 3_600_000;
  const started = spyOn(t3, 'startThread');
  started.mockResolvedValueOnce([null, 'usage limit', reset]);
  await hear(dm('are you around?'));
  await settle();
  expect(events('vacation_failed')).toEqual([]);
  expect(Object.values(state.tasks).filter(reply.isVacation)).toEqual([]);
  expect(pending()).toHaveLength(1);
  expect(sentTo('D_OWNER').some((m) => JSON.stringify(m).includes('wrote to you'))).toBe(false); // no card until it can go on
  expect(sentTo('D_U_ALEX')).toHaveLength(1); // the sender was told a reply is on its way
  expect(JSON.stringify(sentTo('D_U_ALEX')[0])).toContain('A reply is on its way');
  started.mockResolvedValue(['T_VAC', '']);
  vacation.tick(); // the reset is hours away: nothing is taken up
  await settled();
  expect(Object.values(state.tasks).filter(reply.isVacation)).toEqual([]);
  setSystemTime(new Date(reset + 60_000 + VACATION_SETTLE_MS + 1000));
  vacation.tick();
  await settled();
  expect(Object.values(state.tasks).filter(reply.isVacation)).toHaveLength(1);
});

test('a message with a file downloads it through the channels service, never the companions own Slack transport', async () => {
  on();
  const file = { id: 'F_NOTES', name: 'notes.pdf', url_private: 'https://files.invalid/notes.pdf' };
  const routed = spyOn(chat, 'download').mockResolvedValue(['/agent/files/req-notes/notes.pdf']);
  await hear(dm('can you read the attached notes?', { files: [file] }));
  await settle();
  expect(routed).toHaveBeenCalledWith([file], expect.stringMatching(/^req-D_ALEX-/));
  expect(prompts[0]).toContain('/agent/files/req-notes/notes.pdf');
});

test('a start that throws leaves a failed card with Retry and a failed job, and Retry starts the case', async () => {
  on();
  const started = spyOn(t3, 'startThread');
  started.mockResolvedValueOnce([null, 'the agent is not answering']);
  await hear(dm('can you read the attached notes?'));
  await settle();
  const run = jobs.inlineRuns().find((r) => r.name === 'vacation-reply' && r.error);
  expect(run?.error).toContain('the agent is not answering');
  expect(JSON.stringify(run?.data)).toContain('can you read the attached notes?');
  expect(events('vacation_failed')).toHaveLength(1);
  const card = JSON.stringify(bot.updates.at(-1));
  expect(card).toContain("I couldn't start on this: the agent is not answering");
  expect(card).toContain('case_retry');
  expect(card).not.toContain('errand_stop');
  expect(Object.values(state.tasks).filter(reply.isVacation)).toEqual([]);
  started.mockResolvedValue(['T_VAC', '']);
  await press({
    user: { id: OWNER },
    actions: [{ action_id: 'case_retry', value: run?.id ?? '' }],
    channel: { id: 'D_OWNER' },
    message: { ts: '1.0' },
  });
  expect(Object.values(state.tasks).filter(reply.isVacation)).toHaveLength(1);
  expect(started.mock.calls.at(-1)?.[2]).toContain('can you read the attached notes?');
  expect(JSON.stringify(bot.updates.at(-1))).toContain('errand_stop');
});

test('an attempt that fails after the chat started is retried without a second chat, case or join', async () => {
  on();
  const started = spyOn(t3, 'startThread');
  spyOn(tasks, 'postLine').mockRejectedValueOnce(new Error('slack is down'));
  await hear(dm('can you read the attached notes?'));
  await settle();
  const run = jobs.inlineRuns().find((r) => r.name === 'vacation-reply' && r.error);
  expect(run?.error).toContain('slack is down');
  expect(started).toHaveBeenCalledTimes(1);
  expect(Object.values(state.tasks)).toEqual([]);
  await press({
    user: { id: OWNER },
    actions: [{ action_id: 'case_retry', value: run?.id ?? '' }],
    channel: { id: 'D_OWNER' },
    message: { ts: '1.0' },
  });
  expect(started).toHaveBeenCalledTimes(1);
  const cases = Object.values(state.tasks).filter(reply.isVacation);
  expect(cases).toHaveLength(1);
  expect(cases[0]?.thread).toBe('T_VAC');
  expect(ledger.items(theTask()).filter((i) => i.kind === 'in')).toHaveLength(1);
});

test('a second draft for one message is refused, and none goes after the first', async () => {
  on();
  const task = await aMessageFromAlex();
  await agentSends(task, [say('Back Monday.'), say('Also, hello.')]);
  await review();
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  const states = ledger
    .items(task)
    .filter((i) => i.kind === 'message')
    .map((i) => i.state);
  expect(states).toEqual(['sent', 'refused']);
});

test('the persons rules stop a reply whatever the check says: a sender outside the team gets nothing', async () => {
  on();
  const task = await aMessageFromAlex();
  spyOn(bot.users, 'info').mockResolvedValue({ ok: true, user: { id: 'U_ALEX', is_restricted: true } });
  await draft(task, 'Fine.');
  expect(advised).toEqual([]);
  expect(sentTo('D_U_ALEX')).toEqual([]);
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('awaiting_owner'); // waits for Send as is
  expect(events('vacation_skipped').some((e) => e.detail?.includes('outside the team'))).toBe(true);
});

test('vacation mode turned off while the check waits for a reset: the reply never goes', async () => {
  on();
  const task = await aMessageFromAlex();
  const reset = Date.now() + 3_600_000;
  limits.push({ resetsAt: reset });
  await draft(task, 'Back Monday.');
  setSettings({ vacation: false });
  setSystemTime(new Date(reset + 61_000));
  await review();
  expect(JSON.stringify(sentTo('D_U_ALEX'))).not.toContain('Back Monday.');
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('awaiting_owner'); // waits for Send as is
});

// --- files on a reply -----------------------------------------------------------------------------------------------

// The agent saved these files in the case's outbox folder.
function saved(task: Task, ...names: string[]): void {
  const box = join(outbox.outboxFolder(), task.outbox);
  mkdirSync(box, { recursive: true });
  for (const name of names) writeFileSync(join(box, name), 'x');
}

const uploadedTo = (channel: string): Json[] => bot.uploads.filter((u) => u['channel_id'] === channel);

test('a reply with an image passes the check, which is shown the image, and goes with the file', async () => {
  on();
  const task = await aMessageFromAlex('can you confirm the fix?');
  saved(task, 'shot.png');
  await draft(task, 'Fixed, here is the screenshot.', { files: ['shot.png'] });
  expect(advised[0]).toContain('shot.png (PNG image');
  expect(advised[0]).toContain('shown to you as an image');
  expect(shownImages[0]).toHaveLength(1);
  expect(shownImages[0]?.[0]?.startsWith(config.AGENT_FILES)).toBe(true);
  expect(shownImages[0]?.[0]?.endsWith('shot.png')).toBe(true);
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(uploadedTo('D_U_ALEX')).toHaveLength(1);
  const item = ledger.items(task).find((i) => i.kind === 'message');
  expect([item?.state, item?.attachments?.map((a) => [a.name, a.state])]).toEqual(['sent', [['shot.png', 'sent']]]);
  expect(JSON.stringify(sentTo('D_OWNER'))).toContain('shot.png sent');
});

// The agent's turn ends and the next pass gives it the check's send-back, held while the turn ran; the turn the fix starts
// begins (the spy on followUp does not start it).
async function turnEnds(task: Task): Promise<void> {
  machine.endTurn(task, 'answered');
  await review();
  machine.beginTurn(task, 'decision', 'thread');
}

// What the agent was told, for a test that sends the check's instructions nowhere.
function agentHears(): string[] {
  const told: string[] = [];
  spyOn(tasks, 'followUp').mockImplementation((_task, msg) => {
    told.push(msg);
    return Promise.resolve();
  });
  return told;
}

test('a draft that promises files it does not carry goes back to the agent; nothing goes to the sender, and only the attached file goes', async () => {
  on();
  const task = await aMessageFromAlex('can you confirm the fix?');
  saved(task, 'after.png', 'logo-trimmed.png'); // a working file stays home: only what the agent attaches goes
  const told = agentHears();
  answers.push(verdict('fix', { why: 'it promises the screenshots separately' }));
  await draft(task, 'Fixed. I will share the screenshots separately.');
  await turnEnds(task);
  expect(advised[0]).toContain('No file goes with it.');
  expect(advised[0]).toContain('a file it mentions or promises but does not carry');
  expect(shownImages[0]).toEqual([]);
  expect(sentTo('D_U_ALEX')).toEqual([]);
  expect(bot.uploads).toEqual([]);
  expect(bot.actions()).not.toContainEqual(['reply_send', 'reply_change', 'reply_skip']);
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('replaced');
  expect(waitingRow(task)).toBeUndefined();
  expect(told).toHaveLength(1);
  expect(told[0]).toContain('sent it back');
  expect(told[0]).toContain('it promises the screenshots separately');
  expect(told[0]).toContain('attach them');
  // the agent attaches the screenshot: it goes with that file alone
  await draft(task, 'Fixed, here is the screenshot.', { files: ['after.png'] });
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(uploadedTo('D_U_ALEX')).toHaveLength(1);
  const last = ledger.items(task).findLast((i) => i.kind === 'message');
  expect([last?.state, last?.attachments?.map((a) => a.name)]).toEqual(['sent', ['after.png']]);
  expect(told).toHaveLength(1);
});

test('a second draft that still promises files is asked of the owner, not sent back again', async () => {
  on({ vacation_until: new Date(Date.UTC(2030, 11, 20, 12)).toISOString() });
  const task = await aMessageFromAlex('can you confirm the fix?');
  const told = agentHears();
  answers.push(
    verdict('fix', { why: 'it promises the screenshots' }),
    verdict('fix', { why: 'it points at screenshots' }),
  );
  await draft(task, 'I will share the screenshots separately.');
  await turnEnds(task);
  expect(told).toHaveLength(1);
  expect(sentTo('D_U_ALEX')).toEqual([]);
  await draft(task, 'See the screenshots.');
  expect(told).toHaveLength(1);
  expect(sentTo('D_U_ALEX')).toHaveLength(1); // the holding reply only
  expect(bot.actions()).toContainEqual(['reply_send', 'reply_change', 'reply_skip']);
  expect(waitingRow(task)?.body).toContain('still needs a fix: it points at screenshots');
  expect(ledger.items(task).findLast((i) => i.kind === 'message')?.state).toBe('awaiting_owner');
});

// --- what the agent can repair alone ----------------------------------------------------------------------------------

const REPAIRABLE: [string, string, string][] = [
  [
    'a promise the person never made',
    'They will sort out the vendor contact when back.',
    'drop the promise Sam never made',
  ],
  [
    'a claim nothing in the conversation backs',
    'The new icon matches the brand logo.',
    'nothing shows it matches the logo',
  ],
  [
    'files promised separately',
    'Fixed. I will share the screenshots separately.',
    'attach the screenshots or stop mentioning them',
  ],
  [
    'thanks for a confirmation nobody gave',
    'Thanks for confirming the deploy went through.',
    'nobody confirmed a deploy',
  ],
];

for (const [name, text, why] of REPAIRABLE) {
  test(`${name}: the draft goes back to the agent with the reason, and is neither sent nor held`, async () => {
    on({ vacation_until: new Date(Date.UTC(2030, 11, 20, 12)).toISOString() });
    const task = await aMessageFromAlex('can you confirm the fix?');
    const told = agentHears();
    answers.push(verdict('fix', { why }));
    await draft(task, text);
    await turnEnds(task);
    expect(advice).toEqual([['quick', 'lowest']]);
    expect(told).toHaveLength(1);
    expect(told[0]).toContain(why);
    expect(sentTo('D_U_ALEX')).toEqual([]); // not even a holding reply
    expect(bot.uploads).toEqual([]);
    expect(bot.actions()).not.toContainEqual(['reply_send', 'reply_change', 'reply_skip']);
    expect(waitingRow(task)).toBeUndefined();
    expect(events('vacation_holding')).toEqual([]);
    expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('replaced');
  });
}

test('a repaired draft is checked again and goes when it is clean', async () => {
  on();
  const task = await aMessageFromAlex('can you confirm the fix?');
  agentHears();
  answers.push(verdict('fix', { why: 'drop the promise' }), verdict('clean'));
  await draft(task, 'They will sort out the vendor contact when back.');
  await draft(task, 'Sam will look at it when back.');
  expect(advised).toHaveLength(2);
  expect(JSON.stringify(sentTo('D_U_ALEX'))).toContain('Sam will look at it when back.');
});

test('each reply of a case gets its own fix: the second reply is not held for the first one', async () => {
  on();
  const task = await aMessageFromAlex('can you confirm Monday?');
  chatOf();
  const told = agentHears();
  answers.push(verdict('fix', { why: 'drop the promise' }), verdict('clean'));
  await draft(task, 'They will sort it out when back.');
  await turnEnds(task);
  await draft(task, 'Monday works.');
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(told).toHaveLength(1);
  // the sender writes again inside the day: a second reply of the same case
  await hear(dm('Thanks. Could you also confirm Tuesday and book the room?'));
  await settle();
  answers.push(verdict('fix', { why: 'drop the claim' }), verdict('clean'));
  await draft(task, 'Tuesday matches the brand calendar.');
  await turnEnds(task);
  expect(told).toHaveLength(2); // sent back again, not held
  expect(waitingRow(task)).toBeUndefined();
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  await draft(task, 'Tuesday works.');
  expect(sentTo('D_U_ALEX')).toHaveLength(2);
  expect(waitingRow(task)).toBeUndefined();
});

test('a sender writing again before the reply goes starts a new reply, with its own fix', async () => {
  on();
  const task = await aMessageFromAlex('can you confirm Monday?');
  chatOf();
  const told = agentHears();
  answers.push(verdict('fix', { why: 'drop the promise' }), verdict('fix', { why: 'drop the claim' }));
  await draft(task, 'They will sort it out when back.');
  await turnEnds(task);
  expect(told).toHaveLength(1);
  await hear(dm('Also, can you confirm Tuesday?'));
  await settle();
  await draft(task, 'Tuesday matches the brand calendar.');
  await turnEnds(task);
  expect(told).toHaveLength(2);
  expect(waitingRow(task)).toBeUndefined();
  expect(sentTo('D_U_ALEX')).toEqual([]);
});

// The agent's turn ends (its chat finished) as the check's fix instruction had reached it. A turn that handed nothing over
// is first sent its one follow-up for an answer (nudge.ts) and ends when that run does; the first tick sends it (or, when
// the check's card was written in the very millisecond the turn was retaken, counts that card as the agent's own and ends
// the turn at once), the second ends the follow-up's run.
async function fixTurnEnds(task: Task): Promise<void> {
  machine.retakeTurn(task, 'decision', 'thread');
  spyOn(t3, 'snapshot').mockResolvedValue(aSnapshot('completed', 'Done.'));
  await tasks.tick(task);
  await settled();
  const nudgedAt = machine.nudgedAt(task);
  if (!nudgedAt) return;
  spyOn(t3, 'snapshot').mockResolvedValue({
    ...aSnapshot('completed', 'Done.'),
    requested: stamp(epochMs(nudgedAt) + 5),
  });
  await tasks.tick(task);
  await settled();
}

test('a fix the agent answers with no reply gives a sender nothing has reached the standard away note', async () => {
  on({ vacation_until: new Date(Date.UTC(2030, 11, 20, 12)).toISOString() });
  const task = await aMessageFromAlex('can you confirm the fix?');
  chatOf();
  agentHears();
  answers.push(verdict('fix', { why: 'drop the promise' }));
  await draft(task, 'They will sort out the vendor contact when back.');
  expect(sentTo('D_U_ALEX')).toEqual([]);
  await fixTurnEnds(task);
  const out = sentTo('D_U_ALEX');
  expect(out).toHaveLength(1);
  expect(String(out[0]?.text).startsWith(`${VACATION_MARKER} On Sam's behalf while they're away:`)).toBe(true);
  expect(JSON.stringify(out[0])).toContain('Sam is away until Dec 20 and will see this when back.');
  expect(JSON.stringify(out[0])).not.toContain('vendor contact');
  expect(ledger.items(task).findLast((i) => i.kind === 'message')?.state).toBe('sent');
  expect(waitingRow(task)).toBeUndefined();
  expect(reply.record().corrected?.[keyOf(task)]).toBeUndefined();
});

test('a fix the agent answers with no reply leaves a sender who was already answered in peace', async () => {
  on();
  const task = await aMessageFromAlex('can you confirm Monday?');
  chatOf();
  agentHears();
  await draft(task, 'Monday works.');
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  await hear(dm('Thanks. Could you also confirm Tuesday and book the room?'));
  await settle();
  answers.push(verdict('fix', { why: 'drop the claim' }));
  await draft(task, 'Tuesday matches the brand calendar.');
  await fixTurnEnds(task);
  expect(sentTo('D_U_ALEX')).toHaveLength(1); // nothing more: they were told already
  expect(reply.record().corrected?.[keyOf(task)]).toBeUndefined();
});

test('a silent fix gives no away note when the gap says an answer just went to this conversation', async () => {
  on();
  const task = await aMessageFromAlex('can you confirm the fix?');
  chatOf();
  agentHears();
  answers.push(verdict('fix', { why: 'drop the promise' }));
  await draft(task, 'They will sort out the vendor contact when back.');
  reply.record().replied[conversationOf(task)] = Date.now(); // another case just answered this conversation
  await fixTurnEnds(task);
  expect(sentTo('D_U_ALEX')).toEqual([]);
  expect(events('vacation_skipped').some((e) => e.detail?.includes('a moment ago'))).toBe(true);
});

test('an unsure quick check is no reason to hold: the deep tier chooses, and a fix goes back to the agent', async () => {
  on({ vacation_until: new Date(Date.UTC(2030, 11, 20, 12)).toISOString() });
  const task = await aMessageFromAlex('can you confirm the fix?');
  const told = agentHears();
  answers.push(verdict('unsure'), verdict('fix', { why: 'drop the unsupported claim' }));
  await draft(task, 'It matches the brand logo.');
  await turnEnds(task);
  expect(advice).toEqual([
    ['quick', 'lowest'],
    ['deep', 'highest'],
  ]);
  expect(told).toHaveLength(1);
  expect(sentTo('D_U_ALEX')).toEqual([]);
  expect(waitingRow(task)).toBeUndefined();
});

test('a draft that grants access is held for the person: the sender gets the holding reply and the card has the three buttons', async () => {
  on({ vacation_until: new Date(Date.UTC(2030, 11, 20, 12)).toISOString() });
  const task = await aMessageFromAlex('can you give me admin on the production dashboard?');
  const told = agentHears();
  answers.push(verdict('owner', { why: 'it grants access' }));
  await draft(task, 'Done, you are an admin on the production dashboard now.');
  expect(told).toEqual([]);
  expect(bot.actions()).toContainEqual(['reply_send', 'reply_change', 'reply_skip']);
  expect(waitingRow(task)?.body).toContain('it grants access');
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('awaiting_owner');
});

test('a draft that still needs a fix after its repair is held whole for the person, and Send as is sends it', async () => {
  on({ vacation_until: new Date(Date.UTC(2030, 11, 20, 12)).toISOString() });
  const task = await aMessageFromAlex('can you confirm the fix?');
  const told = agentHears();
  answers.push(verdict('fix', { why: 'drop the promise' }), verdict('fix', { why: 'the promise is still there' }));
  await draft(task, 'They will sort out the vendor contact when back.');
  await turnEnds(task);
  await draft(task, 'They will sort out the vendor contact on Monday.');
  expect(told).toHaveLength(1);
  expect(waitingRow(task)?.body).toContain("the agent's second draft still needs a fix: the promise is still there");
  expect(waitingRow(task)?.body).toContain('on Monday.');
  await click('reply_send');
  expect(JSON.stringify(sentTo('D_U_ALEX').at(-1))).toContain('on Monday.');
});

test('a draft that speaks of no file and carries none is checked as before', async () => {
  on();
  const task = await aMessageFromAlex();
  saved(task, 'shot.png');
  await draft(task, 'Back Monday.');
  expect(advised[0]).toContain('No file goes with it.');
  expect(shownImages[0]).toEqual([]);
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(bot.uploads).toEqual([]);
});

test('a file the check flags holds the reply for the person with the files on the card, and Send as is sends both', async () => {
  on({ vacation_until: new Date(Date.UTC(2030, 11, 20, 12)).toISOString() });
  const task = await aMessageFromAlex('can you confirm the fix?');
  saved(task, 'shot.png');
  answers.push(verdict('owner', { why: 'the screenshot shows an internal screen' }));
  await draft(task, 'Fixed, here is the screenshot.', { files: ['shot.png'] });
  expect(sentTo('D_U_ALEX')).toHaveLength(1); // only the holding reply
  expect(uploadedTo('D_U_ALEX')).toEqual([]);
  expect(uploadedTo('D_OWNER')).toHaveLength(1); // the owner sees the file above the card
  const card = JSON.stringify(sentTo('D_OWNER').filter((m) => JSON.stringify(m).includes('only you can give')));
  expect(card).toContain('With 1 file: shot.png');
  expect(waitingRow(task)?.body).toContain('shot.png');
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('awaiting_owner');
  await click('reply_send');
  expect(sentTo('D_U_ALEX')).toHaveLength(2);
  expect(JSON.stringify(sentTo('D_U_ALEX')[1])).toContain('Fixed, here is the screenshot.');
  expect(uploadedTo('D_U_ALEX')).toHaveLength(1);
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('sent');
});

test('a file whose content the check is not shown is held for the person, even when the check says clean', async () => {
  on({ vacation_until: new Date(Date.UTC(2030, 11, 20, 12)).toISOString() });
  const task = await aMessageFromAlex('can you send the report?');
  saved(task, 'report.pdf');
  await draft(task, 'Here is the report.', { files: ['report.pdf'] });
  expect(advised[0]).toContain('report.pdf (PDF file');
  expect(advised[0]).toContain('NOT shown to you');
  expect(shownImages[0]).toEqual([]);
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('awaiting_owner');
  expect(uploadedTo('D_U_ALEX')).toEqual([]);
  expect(ledger.items(task).find((i) => i.kind === 'final')?.text).toContain('report.pdf could not be checked');
});

test('a small text file is quoted to the check and goes with the reply', async () => {
  on({ vacation_until: new Date(Date.UTC(2030, 11, 20, 12)).toISOString() });
  const task = await aMessageFromAlex('can you send the log?');
  saved(task, 'log.txt');
  writeFileSync(join(outbox.outboxFolder(), task.outbox, 'log.txt'), 'all green');
  await draft(task, 'The log.', { files: ['log.txt'] });
  expect(advised[0]).toContain('all green');
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(uploadedTo('D_U_ALEX')).toHaveLength(1);
});

test('a reply the owner asked for still goes through the check for its files, told the owner asked', async () => {
  const task = await afterDeclined();
  saved(task, 'shot.png');
  await draft(task, 'Fixed, here is the screenshot.', { files: ['shot.png'] });
  expect(advised.at(-1)).toContain('asked for this reply themselves');
  expect(shownImages.at(-1)).toHaveLength(1);
  expect(sentTo('D_U_ALEX')).toHaveLength(2);
  expect(uploadedTo('D_U_ALEX')).toHaveLength(1);
});

// --- a send-back is about one draft ---------------------------------------------------------------------------------------

const traced = (task: Task): string[] =>
  events('trace')
    .filter((e) => e.task === keyOf(task))
    .map((e) => `${e.title}: ${e.detail}`);

// What T3 is told, with T3 saying it queued each message behind the running step.
function t3Queues(): string[] {
  t3Quiet();
  const sends: string[] = [];
  spyOn(t3, 'send').mockImplementation((_tid, msg) => {
    sends.push(msg);
    return Promise.resolve({ ok: true, delivery: 'queued' });
  });
  return sends;
}

test('a send-back waits for the agent turn; a newer reply that went before the agent read it drops it, and the trace says so', async () => {
  on();
  const task = await aMessageFromAlex('can you confirm the fix?');
  const told = agentHears();
  answers.push(verdict('fix', { why: 'your notes do not back these details' }), verdict('clean'));
  await draft(task, 'All done: the fix is live in production.');
  expect(told).toEqual([]); // held: the agent is still running and has not read anything
  await draft(task, 'All done, the fix is in.'); // the agent hands in a newer draft; the check clears it
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  await turnEnds(task);
  expect(told).toEqual([]); // the send-back is about the first draft: dropped, never delivered
  expect(reply.record().backs).toBeUndefined();
  expect(traced(task).some((l) => l.includes('superseded') && l.includes('is sent'))).toBe(true);
  expect(advised).toHaveLength(2); // no third round of checks
  expect(sentTo('D_U_ALEX')).toHaveLength(1); // and no second reply
});

test('a send-back goes to the agent when no newer reply stands, and a newer draft that waits for the owner drops it too', async () => {
  on();
  const task = await aMessageFromAlex('can you confirm the fix?');
  const told = agentHears();
  answers.push(verdict('fix', { why: 'drop the claim' }));
  await draft(task, 'The fix is live in production.');
  await turnEnds(task);
  expect(told).toHaveLength(1);
  expect(traced(task).filter((l) => l.includes('superseded'))).toEqual([]);
  // a second case: the newer draft waits for the owner when the send-back would be read
  const other = await aMessageFromAlex('and Tuesday?');
  expect(other).toBe(task);
  answers.push(verdict('fix', { why: 'drop the promise' }), verdict('owner', { why: 'it commits them' }));
  await draft(task, 'They will pay the invoice.');
  await draft(task, 'I will pay the invoice on Friday.');
  expect(ledger.items(task).findLast((i) => i.kind === 'message')?.state).toBe('awaiting_owner');
  await turnEnds(task);
  expect(told).toHaveLength(1); // nothing new: that send-back was dropped
  expect(traced(task).filter((l) => l.includes('superseded'))).toHaveLength(1);
});

test('the replayed incident: the owner directs the work, a draft is sent back, a newer one goes, and nothing loops', async () => {
  on();
  const task = await aMessageFromAlex('can you confirm the fix?');
  const sends = t3Queues();
  await ownerWrites(task, 'Use your MCP. Schedule everything. Say all done');
  sends.length = 0;
  answers.push(verdict('fix', { why: 'your notes do not back these details' }), verdict('clean'));
  await draft(task, 'All done: all 14 posts are scheduled for Monday.');
  await draft(task, 'All done, everything is scheduled.');
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  await tasks.finishTurn(task, { ...aSnapshot('completed', 'Done.'), asked: [] });
  await settled();
  await review();
  expect(sends).toEqual([]); // the agent never reads the stale send-back
  expect(advised).toHaveLength(2);
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(waitingRow(task)).toBeUndefined(); // and the owner is not asked about a reply that went
  expect(
    ledger
      .items(task)
      .filter((i) => i.kind === 'message')
      .map((i) => i.state),
  ).toEqual(['replaced', 'sent']);
});

test('after the deep tier sends a draft back, the next draft to that sender is checked by the deep tier, never the quick tier alone', async () => {
  on();
  const task = await aMessageFromAlex('can you confirm the fix?');
  agentHears();
  answers.push(verdict('unsure'), verdict('fix', { why: 'drop the claim' }), verdict('clean'));
  await draft(task, 'It matches the brand logo.');
  expect(reply.record().strict?.[keyOf(task)]).toBe(true);
  await turnEnds(task);
  await draft(task, 'The logo is as before.');
  expect(advice).toEqual([
    ['quick', 'lowest'],
    ['deep', 'highest'],
    ['deep', 'highest'],
  ]);
  expect(advised[2]).toContain('the check of a draft that follows one you sent back');
  expect(advised[2]).not.toContain('an earlier quick check was unsure');
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(reply.record().strict).toEqual({}); // the reply went: the mark is gone
});

test('after the quick tier sends a draft back, the next draft is checked by the quick tier again', async () => {
  on();
  const task = await aMessageFromAlex('can you confirm the fix?');
  agentHears();
  answers.push(verdict('fix', { why: 'drop the claim' }), verdict('clean'));
  await draft(task, 'It matches the brand logo.');
  expect(reply.record().strict).toBeUndefined();
  await turnEnds(task);
  await draft(task, 'The logo is as before.');
  expect(advice).toEqual([
    ['quick', 'lowest'],
    ['quick', 'lowest'],
  ]);
});

test("the owner's words in the case thread back the draft in the check's brief, and a claim they directed is not for the owner", async () => {
  on();
  const task = await aMessageFromAlex('can you confirm the fix?');
  t3Queues();
  await draft(task, 'Monday works.');
  expect(advised[0]).not.toContain('own words in this case');
  const again = await aMessageFromAlex('and the posts?');
  expect(again).toBe(task);
  await ownerWrites(task, 'Use your MCP. Schedule everything. Say all done');
  await draft(task, 'All done, everything is scheduled.');
  const brief = advised.at(-1) ?? '';
  expect(brief).toContain("Sam's own words in this case, written to the agent");
  expect(brief).toContain('Use your MCP. Schedule everything. Say all done');
  expect(brief).toContain('A claim Sam told the agent to make, or work Sam directed in those words, is backed');
  expect(brief).toContain('never choose owner for it');
  expect(brief).toContain('Send a draft back only for a real error');
  expect(sentTo('D_U_ALEX')).toHaveLength(2);
  expect(waitingRow(task)).toBeUndefined();
});

test("a check's send-back is the check's word: not recorded or traced as the owner writing, and no Queued notice", async () => {
  on();
  const task = await aMessageFromAlex('can you confirm the fix?');
  const sends = t3Queues();
  await ownerWrites(task, 'Say all done');
  const fromOwner = (): number => ledger.items(task).filter((i) => i.kind === 'in' && i.by === OWNER).length;
  const wrote = (): number =>
    events('received').filter((e) => e.task === keyOf(task) && e.title === `${chat.name(OWNER)} wrote`).length;
  expect([fromOwner(), wrote()]).toEqual([1, 1]);
  sends.length = 0;
  answers.push(verdict('fix', { why: 'drop the claim' }));
  await draft(task, 'All done: the fix is live in production.');
  await tasks.finishTurn(task, { ...aSnapshot('completed', 'Done.'), asked: [] });
  await settled();
  expect(sends).toHaveLength(1); // the agent is told, and T3 queued it
  expect(sends[0]?.startsWith('The check read your draft')).toBe(true); // not "Sam: ..."
  expect([fromOwner(), wrote()]).toEqual([1, 1]); // still one message of the owner's
  expect(JSON.stringify(bot.messages)).not.toContain('Queued: the agent reads this');
  expect(JSON.stringify(bot.messages)).not.toContain('The agent gets your decision');
  expect(traced(task).filter((l) => l.startsWith('The check sent a draft back to the agent: '))).toHaveLength(1);
  expect(ledger.items(task).find((i) => i.kind === 'message')?.note).toContain('the check sent it back to the agent');
});

// --- a sender who writes again after the reply went ------------------------------------------------------------------------

test('a sender who tags the companion after its reply went starts a new round, so the new reply is not refused; the stale send-back rule holds inside it', async () => {
  on({ access: ['U_ALEX'] });
  user.rootUser = OWNER;
  const sends = t3Queues();
  await hear(inChannel(`<@${OWNER}> can you check the banner?`, { ts: '905.0002' }));
  await settle();
  const kase = theTask();
  await draft(kase, 'The banner is fixed.');
  const marked = (): Json[] => sentTo(PICKED).filter((m) => String(m.text).startsWith(VACATION_MARKER));
  expect(marked()).toHaveLength(1);
  machine.endTurn(kase, 'answered');
  setSystemTime(new Date(Date.now() + 5_000));
  // the sender writes again in the thread, tagging the companion: someone who may give it work, so it reaches the agent directly
  await receive(
    routing.route,
    inChannel(`${TAG()} it should be now, but first show me an example`, { thread_ts: '905.0002' }),
    true,
  );
  await settle();
  expect(sends.at(-1)).toContain('first show me an example');
  expect(reply.record().followed?.[keyOf(kase)]).toBeGreaterThan(0); // a new round began
  await draft(kase, 'Here is an example: the banner now reads "Welcome".');
  expect(marked()).toHaveLength(2);
  expect(ledger.items(kase).filter((i) => i.state === 'refused')).toEqual([]);
  // inside that round the rules of a send-back hold: a draft sent back, a newer one cleared, the send-back dropped
  answers.push(verdict('fix', { why: 'drop the claim' }), verdict('clean'));
  sends.length = 0;
  machine.endTurn(kase, 'answered');
  setSystemTime(new Date(Date.now() + 5_000));
  await receive(
    routing.route,
    inChannel(`${TAG()} and a second example please`, { thread_ts: '905.0002', ts: '906.0002' }),
    true,
  );
  await settle();
  sends.length = 0;
  await draft(kase, 'The banner matches the brand logo.');
  await draft(kase, 'A second example: the banner reads "Hello".');
  expect(marked()).toHaveLength(3);
  machine.endTurn(kase, 'answered');
  await review();
  expect(sends).toEqual([]);
  expect(traced(kase).filter((l) => l.includes('superseded'))).toHaveLength(1);
});

// --- a refused reply is never passed off as sent -----------------------------------------------------------------------------

test('a turn that ends with the reply refused and nothing sent tells the owner plainly, by code, and leaves the case open', async () => {
  on();
  const task = await aMessageFromAlex('can you confirm the fix?');
  t3Queues();
  await draft(task, 'Monday works.');
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  // a new turn: the agent drafts again (the sender wrote nothing new, so no new round) and says it re-sent the reply
  machine.endTurn(task, 'answered');
  setSystemTime(new Date(Date.now() + 5_000));
  machine.beginTurn(task, 'colleague', 'thread', 'U_ALEX');
  await draft(task, 'Monday works, as I said.');
  expect(ledger.items(task).findLast((i) => i.kind === 'message')?.state).toBe('refused');
  const before = sentTo('D_OWNER').length;
  await tasks.finishTurn(task, { ...aSnapshot('completed', "I've re-sent the reply to Alex."), asked: [] });
  await settled();
  const told = sentTo('D_OWNER')
    .slice(before)
    .map((m) => JSON.stringify(m));
  expect(
    told.some((m) => m.includes('Nothing went to') && m.includes('Alex') && m.includes('already under review, sent')),
  ).toBe(true);
  expect(told.some((m) => m.includes("I've re-sent"))).toBe(false);
  expect(task.closed).toBeUndefined();
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
});

test('the vacation brief tells the agent to read what became of a reply before it says one went', async () => {
  on();
  await aMessageFromAlex('can you confirm the fix?');
  expect(prompts[0]).toContain('read what became of it in receipts.json');
  expect(prompts[0]).toContain('a reply whose receipt says refused did not go');
});

// --- what the sender sent ---------------------------------------------------------------------------------------------------

// A message from Alex with files and no words, the files saved as the channels service saves them.
async function filesFromAlex(text: string, ...names: string[]): Promise<Task> {
  spyOn(chat, 'download').mockImplementation((files, folder) => {
    mkdirSync(join(config.FILES, folder), { recursive: true });
    return Promise.resolve(
      (files ?? []).map((f) => {
        const name = String(f['name']);
        writeFileSync(join(config.FILES, folder, name), 'x');
        return join(config.AGENT_FILES, folder, name);
      }),
    );
  });
  await hear(
    dm(text, { files: names.map((name) => ({ id: `F_${name}`, name, url_private: `https://files.invalid/${name}` })) }),
  );
  await settle();
  return theTask();
}

test('a draft that thanks for an image the sender sent is clean, and the check is given that image', async () => {
  on();
  const task = await filesFromAlex('', 'logo.png');
  await draft(task, 'Thanks for the screenshot. The logo is still small on your phone; a fix is in review.');
  expect(advised[0]).toContain('What Alex sent: the files in those messages (they are theirs, not part of the reply)');
  expect(advised[0]).toContain('logo.png (PNG image');
  expect(advised[0]).toContain('shown to you as an image');
  expect(advised[0]).toContain('supports a draft that thanks them for it or describes what it shows');
  expect(advised[0]).toContain('No file goes with it.');
  expect(shownImages[0]).toHaveLength(1);
  expect(shownImages[0]?.[0]).toBe(join(config.AGENT_FILES, task.outbox, 'logo.png'));
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('sent');
});

test('a message of an image alone reads "[sent an image: logo.png]" to the check, never empty', async () => {
  on();
  const task = await filesFromAlex('', 'logo.png', 'notes.pdf');
  await draft(task, 'Thanks, I will look at it.');
  expect(advised[0]).toContain('Alex wrote:\n[sent an image: logo.png] [sent a file: notes.pdf]\n');
  expect(advised[0]).not.toContain('(nothing)');
  expect(advised[0]).toContain('notes.pdf (PDF file');
  expect(shownImages[0]).toHaveLength(1); // the PDF is named but not shown as an image
});

test('the conversation lines say who sent a file: a message with no words reads as the file it sent', () => {
  expect(
    withFileMarkers([
      '[10:00] Alex: ',
      '    files (fetch by id): logo.png [F1], my notes.pdf [F2]',
      '[10:01] Jo: looks off',
      '    files (fetch by id): old.JPG [F3]',
    ]),
  ).toEqual([
    '[10:00] Alex: [sent an image: logo.png] [sent a file: my notes.pdf]',
    '[10:01] Jo: looks off [sent an image: old.JPG]',
  ]);
  expect(withFileMarkers(['    files (fetch by id): lone.png [F9]'])).toEqual([
    '    files (fetch by id): lone.png [F9]',
  ]);
});

test('the check carries up to half its images for what the sender sent, and the reply gets the rest', async () => {
  on();
  const task = await filesFromAlex('', 'in1.png', 'in2.png', 'in3.png', 'in4.png', 'in5.png');
  const out = ['out1.png', 'out2.png', 'out3.png', 'out4.png'];
  saved(task, ...out);
  await draft(task, 'Thanks, here are mine.', { files: out });
  const seen = (shownImages[0] ?? []).map((p) => p.split('/').at(-1));
  expect(seen).toEqual(['in1.png', 'in2.png', 'in3.png', 'out1.png', 'out2.png', 'out3.png']);
  expect(advised[0]).toContain('in4.png (PNG file'); // over the budget of images: named, not shown
  expect(advised[0]).toContain('out4.png (PNG file');
});

test('what the sender did not use of its half goes to the reply', async () => {
  on();
  const task = await filesFromAlex('', 'in1.png');
  const out = ['out1.png', 'out2.png', 'out3.png', 'out4.png', 'out5.png', 'out6.png'];
  saved(task, ...out);
  await draft(task, 'Thanks, here are mine.', { files: out });
  expect((shownImages[0] ?? []).map((p) => p.split('/').at(-1))).toEqual([
    'in1.png',
    'out1.png',
    'out2.png',
    'out3.png',
    'out4.png',
    'out5.png',
  ]);
});

test('the sender files stay for the second check: a repaired draft is shown them again', async () => {
  on();
  const task = await filesFromAlex('', 'logo.png');
  agentHears();
  answers.push(verdict('fix', { why: 'drop the promise' }), verdict('clean'));
  await draft(task, 'Sam will fix it on Monday.');
  await draft(task, 'Thanks for the screenshot.');
  expect(shownImages).toHaveLength(2);
  expect(shownImages[1]).toHaveLength(1);
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
});

test('a repaired draft is checked against the same conversation lines as the first', async () => {
  on();
  const gathered = ['[10:00] Alex: is the logo fixed?', '[10:01] Jo: it is in review'];
  spyOn(errands, 'gather').mockResolvedValue([gathered, []]);
  const task = await aMessageFromAlex('is the logo fixed?');
  agentHears();
  answers.push(verdict('fix', { why: 'drop the promise' }), verdict('clean'));
  await draft(task, 'Sam will fix it on Monday.');
  await draft(task, 'It is in review.');
  expect(advised).toHaveLength(2);
  for (const prompt of advised) {
    expect(prompt).toContain('- [10:00] Alex: is the logo fixed?');
    expect(prompt).toContain('- [10:01] Jo: it is in review');
  }
  expect(reply.record().context?.[keyOf(task)]).toBeUndefined(); // the reply went: the exchange is over
});

test('a fix instruction tells the agent to resubmit and to report only what it changed, with no talk of internal files', () => {
  const text = briefs.vacationFix({ who: 'Alex', why: 'drop the promise' });
  expect(text).toContain('drop the promise');
  expect(text).toContain('sends the reply after the check, so do not look at whether it went');
  expect(text).toContain('says only what you changed in the reply');
  expect(text).not.toContain('receipts');
});

// --- the cheap first look and the full process -----------------------------------------------------------------------------

test('every message first gets a cheap look on the quick tier: small, and nothing but the message', async () => {
  on({ vacation_note: 'Urgent things go to Jo.' });
  await aMessageFromAlex('can you confirm the date?');
  expect(looked).toHaveLength(1);
  expect(looked[0]?.[1]).toBe('lowest');
  expect(String(looked[0]?.[0])).toContain('can you confirm the date?');
  expect(String(looked[0]?.[0])).not.toContain('Urgent things go to Jo.'); // no notes, no conversation
  expect(String(looked[0]?.[0]).length).toBeLessThan(1500);
});

test('a substantive message gets the full process: the persons history, a standard-tier draft, the quick check', async () => {
  on();
  const task = await aMessageFromAlex('where is the runbook for deploys?');
  expect(user.searches.length).toBeGreaterThan(1);
  expect(startedOn).toEqual(['standard']);
  await draft(task, 'The runbook is in the wiki.');
  expect(advice[0]).toEqual(['quick', 'lowest']);
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  // the case shows which tier did what
  const note = ledger.items(task).find((i) => i.kind === 'final')?.text ?? '';
  expect(note).toContain('first look: quick tier (not trivial)');
  expect(note).toContain('draft: standard tier');
  expect(note).toContain('check: quick tier');
});

test('a message with no usable first look gets the full process', async () => {
  on();
  firstLooks.push('I am not sure!');
  await aMessageFromAlex('can you confirm Monday?');
  expect(startedOn).toEqual(['standard']);
});

test('a trivial message is answered with the away note: no draft turn, no history search, no check', async () => {
  on({ vacation_until: new Date(Date.UTC(2030, 11, 20, 12)).toISOString(), vacation_note: 'Urgent things go to Jo.' });
  firstLooks.push('{"trivial": true, "why": "a greeting"}');
  await hear(dm('hi, are you around?'));
  await settle();
  expect(startedOn).toEqual([]);
  expect(user.searches).toEqual([]);
  expect(advised).toEqual([]);
  const out = sentTo('D_U_ALEX');
  expect(out).toHaveLength(1);
  expect(String(out[0]?.text).startsWith(`${VACATION_MARKER} On Sam's behalf while they're away:`)).toBe(true);
  expect(JSON.stringify(out[0])).toContain(
    'Sam is away until Dec 20 and will see this when back. Urgent things go to Jo.',
  );
  const task = theTask();
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('sent');
  expect(events('vacation_seen')).toHaveLength(1);
  expect(events('vacation_sent')).toHaveLength(1);
  const note = ledger.items(task).find((i) => i.kind === 'final')?.text ?? '';
  expect(note).toContain('first look: quick tier (trivial)');
  expect(note).toContain('draft: none');
  expect(note).toContain('check: none');
  expect(JSON.stringify(sentTo('D_OWNER'))).toContain('Replied for you');
  expect(waitingRow(task)).toBeUndefined();
  // the card ends saying the note went and to whom, with no Stop button
  const card = JSON.stringify(bot.updates.findLast((u) => u['ts'] === task.case?.private.ts));
  expect(card).toContain('Sent to Alex');
  expect(card).not.toContain('errand_stop');
});

test("a trivial message is still held to the person's rules: a sender outside the team gets nothing", async () => {
  on();
  firstLooks.push('{"trivial": true}');
  spyOn(bot.users, 'info').mockResolvedValue({ ok: true, user: { id: 'U_ALEX', is_restricted: true } });
  await hear(dm('thanks!'));
  await settle();
  expect(sentTo('D_U_ALEX')).toEqual([]);
  expect(events('vacation_skipped').some((e) => e.detail?.includes('outside the team'))).toBe(true);
});

test('out of usage at the first look: the message waits for the reset and is looked at then, never failing', async () => {
  on();
  const reset = Date.now() + 2 * 3_600_000;
  firstLimits.push({ resetsAt: reset });
  await hear(dm('are you around?'));
  await settle();
  expect(events('vacation_failed')).toEqual([]);
  expect(pending()).toHaveLength(1);
  expect(prompts).toEqual([]);
  // the sender is told at once that a reply is on its way, once
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(JSON.stringify(sentTo('D_U_ALEX')[0])).toContain('A reply is on its way');
  vacation.tick(); // the reset is hours away
  await settled();
  expect(prompts).toEqual([]);
  setSystemTime(new Date(reset + 60_000 + 1000));
  vacation.tick();
  await settled();
  expect(prompts).toHaveLength(1);
});

test('messages from one person in a burst are one conversation, answered once', async () => {
  on();
  await hear(inChannel(`<@${OWNER}> can you review the deploy?`, { user: 'U_ALI', ts: '810.0002' }));
  await hear(inChannel(`<@${OWNER}> also the config change`, { user: 'U_ALI', ts: '811.0002' }));
  await hear(inChannel(`<@${OWNER}> and the docs`, { user: 'U_ALEX', ts: '812.0002' })); // someone else: another conversation
  expect(pending()).toHaveLength(2);
  vacation.tick(); // not quiet yet: nothing starts
  await settled();
  expect(prompts).toEqual([]);
  setSystemTime(new Date(Date.now() + VACATION_SETTLE_MS + 1000));
  vacation.tick();
  await settled();
  expect(prompts).toHaveLength(2);
  const both = prompts.find((p) => p.includes('review the deploy')) ?? '';
  expect(both).toContain('also the config change');
  expect(both).not.toContain('and the docs');
  expect(looked).toHaveLength(2); // one first look each, not one per message
});

test('a lone message does not wait for a burst: it starts the moment it settles, ten seconds after it came', async () => {
  on();
  await hear(dm('are you around on Monday?'));
  setSystemTime(new Date(Date.now() + VACATION_SETTLE_MS - 500));
  vacation.tick();
  await settled();
  expect(prompts).toEqual([]);
  setSystemTime(new Date(Date.now() + 600));
  vacation.tick();
  await settled();
  expect(prompts).toHaveLength(1);
});

test('messages that keep arriving are waited for, but never longer than 45 seconds from the first', async () => {
  on();
  const t0 = Date.now();
  await hear(dm('one question', { ts: '910.0001' }));
  for (let i = 0; i < 4; i++) {
    setSystemTime(new Date(Date.now() + 8000));
    await hear(dm(`more ${i}`, { ts: `91${i + 1}.0001` }));
    vacation.tick();
    await settled();
  }
  expect(prompts).toEqual([]); // 32 seconds in, still arriving
  for (let i = 0; i < 9; i++) {
    setSystemTime(new Date(Date.now() + 8000));
    await hear(dm(`and ${i}`, { ts: `92${i}.0001` }));
    vacation.tick();
    await settled();
    if (prompts.length) break;
  }
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('one question');
  expect(prompts[0]).toContain('more 3');
  expect(Date.now() - t0).toBeGreaterThanOrEqual(VACATION_BATCH_MAX_MS);
  expect(Date.now() - t0).toBeLessThanOrEqual(VACATION_BATCH_MAX_MS + 8000);
});

test("a person's name, then the real question eight seconds later, is one case and one reply", async () => {
  on();
  await hear(dm('Sam', { ts: '930.0001' }));
  setSystemTime(new Date(Date.now() + 8000));
  vacation.tick(); // the name alone would have settled by now: it waits for the real message
  await settled();
  expect(prompts).toEqual([]);
  await hear(dm('can you review my PR?', { ts: '931.0001' }));
  await hear(dm('it is the deploy one', { ts: '932.0001' }));
  setSystemTime(new Date(Date.now() + VACATION_SETTLE_MS + 1000));
  vacation.tick();
  await settled();
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('Sam\ncan you review my PR?\nit is the deploy one');
  expect(Object.values(state.tasks).filter(reply.isVacation)).toHaveLength(1);
  expect(sentTo('D_OWNER').filter((m) => JSON.stringify(m).includes('wrote to you'))).toHaveLength(1);
});

test('a batch that is still only a greeting after 90 seconds is handled alone', async () => {
  on();
  await hear(dm('hi', { ts: '940.0001' }));
  setSystemTime(new Date(Date.now() + VACATION_GREETING_WAIT_MS - 1000));
  vacation.tick();
  await settled();
  expect(prompts).toEqual([]);
  expect(looked).toEqual([]);
  setSystemTime(new Date(Date.now() + 2000));
  vacation.tick();
  await settled();
  expect(looked).toHaveLength(1); // the first look, as for any batch
});

test('a message that arrives while the case is being drafted joins it: one card, the draft redone, one reply', async () => {
  on();
  const task = await aMessageFromAlex('can you confirm Monday?');
  bot.updates.length = 0;
  const sends: string[] = [];
  t3Quiet();
  spyOn(t3, 'send').mockImplementation((_tid, msg) => {
    sends.push(msg);
    return Promise.resolve({ ok: true });
  });
  failures.push('the agent is away'); // a draft is in, its check waits for a retry
  await agentSends(task, [say('Monday works.')]);
  advised.length = 0;
  await hear(dm('and Tuesday too?'));
  await settle();
  expect(prompts).toHaveLength(1); // no second case, no second chat
  expect(Object.values(state.tasks).filter(reply.isVacation)).toHaveLength(1);
  expect(sentTo('D_OWNER').filter((m) => JSON.stringify(m).includes('wrote to you'))).toHaveLength(1);
  // the same card shows both messages
  const card = JSON.stringify(bot.updates.at(-1));
  expect(card).toContain('can you confirm Monday?');
  expect(card).toContain('and Tuesday too?');
  // the agent is told, and the withdrawn draft is not checked or sent
  expect(sends).toHaveLength(1);
  expect(sends[0]).toContain('can you confirm Monday?\nand Tuesday too?');
  expect(ledger.items(task).find((i) => i.kind === 'message')?.state).toBe('replaced');
  expect(sentTo('D_OWNER').some((m) => JSON.stringify(m).includes('item it can fix'))).toBe(false);
  await review();
  expect(advised).toEqual([]);
  expect(sentTo('D_U_ALEX')).toEqual([]);
  // the new draft is checked once and goes: one reply
  await agentSends(task, [say('Monday and Tuesday both work.')]);
  await review();
  expect(advised).toHaveLength(1);
  expect(advised[0]).toContain('Monday and Tuesday both work.');
  expect(advised[0]).toContain('can you confirm Monday?\nand Tuesday too?');
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(events('vacation_sent')).toHaveLength(1);
});

const cardsFor = (): number => sentTo('D_OWNER').filter((m) => JSON.stringify(m).includes('wrote to you')).length;

test('a draft waiting on the owner is replaced by a newer message: one card, no stale decision, the draft redone', async () => {
  on();
  const task = await aMessageFromAlex('can you confirm Monday?');
  t3Quiet();
  const sends: string[] = [];
  spyOn(t3, 'send').mockImplementation((_tid, msg) => {
    sends.push(msg);
    return Promise.resolve({ ok: true });
  });
  await draft(task, 'Monday works.', { approve: true });
  const stale = ledger.items(task).find((i) => i.kind === 'message');
  expect(stale?.state).toBe('awaiting_owner');
  expect(waitingRow(task)).toBeDefined();
  bot.updates.length = 0;
  await hear(dm('and Tuesday too?'));
  await settle();
  expect(prompts).toHaveLength(1);
  expect(Object.values(state.tasks).filter(reply.isVacation)).toHaveLength(1);
  expect(cardsFor()).toBe(1);
  expect(stale?.state).toBe('replaced');
  expect(waitingRow(task)).toBeUndefined();
  expect(JSON.stringify(bot.updates)).toContain('Replaced');
  expect(JSON.stringify(bot.updates.at(-1))).toContain('and Tuesday too?');
  expect(sends).toHaveLength(1);
  expect(sends[0]).toContain('can you confirm Monday?\nand Tuesday too?');
  // a tap on the stale card decides nothing
  await click('reply_send');
  expect(sentTo('D_U_ALEX')).toEqual([]);
  await draft(task, 'Monday and Tuesday both work.');
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(JSON.stringify(sentTo('D_U_ALEX')[0])).toContain('Monday and Tuesday both work.');
});

test('a case that sent its holding reply takes a newer message in, and its real reply is not held by the gap', async () => {
  on({ vacation_until: new Date(Date.UTC(2030, 11, 20, 12)).toISOString() });
  const task = await aMessageFromAlex('can you sign the contract?');
  t3Quiet();
  const sends: string[] = [];
  spyOn(t3, 'send').mockImplementation((_tid, msg) => {
    sends.push(msg);
    return Promise.resolve({ ok: true });
  });
  answers.push(verdict('owner', { why: 'a contract only they can sign' }));
  await draft(task, 'Yes, go ahead and sign it.');
  expect(sentTo('D_U_ALEX')).toHaveLength(1); // the holding reply
  expect(waitingRow(task)).toBeDefined();
  await hear(dm('it is urgent, the deadline is today'));
  await settle();
  expect(events('vacation_skipped')).toEqual([]);
  expect(prompts).toHaveLength(1);
  expect(cardsFor()).toBe(1);
  expect(waitingRow(task)).toBeUndefined();
  expect(sends).toHaveLength(1);
  expect(sends[0]).toContain('can you sign the contract?\nit is urgent, the deadline is today');
  // the redraft is checked and goes: the sender was told once already, and the gap does not hold it
  await draft(task, 'Sam will confirm today.');
  expect(sentTo('D_U_ALEX')).toHaveLength(2);
  expect(JSON.stringify(sentTo('D_U_ALEX')[1])).toContain('Sam will confirm today.');
  expect(events('vacation_sent')).toHaveLength(1);
});

test('a redraft flagged again does not tell the sender a second time', async () => {
  on({ vacation_until: new Date(Date.UTC(2030, 11, 20, 12)).toISOString() });
  const task = await aMessageFromAlex('can you sign the contract?');
  t3Quiet();
  answers.push(verdict('owner', { why: 'a contract' }), verdict('owner', { why: 'a contract' }));
  await draft(task, 'Yes, go ahead and sign it.');
  await hear(dm('please, today'));
  await settle();
  await draft(task, 'Yes, signing it today.');
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(waitingRow(task)?.body).toContain('Yes, signing it today.');
  expect(waitingRow(task)?.body).toContain('They were told you are away');
  expect(toPeople()).toHaveLength(1); // the holding reply, once, in Sent
});

test('a held case the owner declines leaves no holding entry', async () => {
  const task = await aContractQuestion();
  expect(reply.record().holding?.[keyOf(task)]).toBe(true);
  await click('reply_skip');
  expect(reply.record().holding?.[keyOf(task)]).toBeUndefined();
  expect(reply.wasHeld(task, 'U_ALEX')).toBe(false);
});

test('a held case whose real reply is sent leaves no holding entry', async () => {
  const task = await aContractQuestion();
  expect(reply.record().holding?.[keyOf(task)]).toBe(true);
  await click('reply_send');
  expect(reply.record().holding?.[keyOf(task)]).toBeUndefined();
});

// The agent's chat of a case: what it is told is collected.
function chatOf(): string[] {
  t3Quiet();
  const sends: string[] = [];
  spyOn(t3, 'send').mockImplementation((_tid, msg) => {
    sends.push(msg);
    return Promise.resolve({ ok: true });
  });
  return sends;
}

test('a follow-up question after the reply went reaches the agent in the same case and gets one reply', async () => {
  on();
  const task = await aMessageFromAlex('can you confirm Monday?');
  const sends = chatOf();
  await draft(task, 'Monday works.');
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  bot.updates.length = 0;
  // inside the gap: it is the case's follow-up, not a second case
  await hear(dm('Thanks. Could you also confirm Tuesday and book the room?'));
  await settle();
  expect(prompts).toHaveLength(1);
  expect(Object.values(state.tasks).filter(reply.isVacation)).toHaveLength(1);
  expect(events('vacation_skipped')).toEqual([]);
  expect(sends).toHaveLength(1);
  expect(sends[0]).toContain('after your reply went');
  expect(sends[0]).toContain('Could you also confirm Tuesday and book the room?');
  expect(sends[0]).toContain('Monday works.');
  expect(sends[0]).toContain('"no_action"');
  expect(cardsFor()).toBe(1);
  expect(JSON.stringify(bot.updates.at(-1))).toContain('Could you also confirm Tuesday and book the room?');
  // the new draft goes through the same check and goes once
  advised.length = 0;
  await draft(task, 'Tuesday works; the room needs Sam.');
  expect(advised).toHaveLength(1);
  expect(sentTo('D_U_ALEX')).toHaveLength(2);
  expect(JSON.stringify(sentTo('D_U_ALEX')[1])).toContain('Tuesday works; the room needs Sam.');
  expect(events('vacation_sent')).toHaveLength(2);
  // a second draft for the same follow-up is still refused
  await draft(task, 'Also the room is free.');
  expect(sentTo('D_U_ALEX')).toHaveLength(2);
});

test('a follow-up whose hand-over to the agent failed is retried without recording or sending it twice', async () => {
  on();
  const task = await aMessageFromAlex('can you confirm Monday?');
  const sends = chatOf();
  await draft(task, 'Monday works.');
  const before = ledger.items(task).length;
  spyOn(tasks, 'passOn').mockRejectedValueOnce(new Error('the agent is away'));
  await hear(dm('Thanks. Could you also confirm Tuesday?'));
  await settle();
  const run = jobs.inlineRuns().find((r) => r.name === 'vacation-reply' && r.error);
  expect(run?.error).toContain('the agent is away');
  expect(sends).toEqual([]);
  expect(ledger.items(task).filter((i) => i.kind === 'in')).toHaveLength(2); // the follow-up is in the case
  const round = reply.record().followed?.[keyOf(task)];
  await press({
    user: { id: OWNER },
    actions: [{ action_id: 'case_retry', value: run?.id ?? '' }],
    channel: { id: 'D_OWNER' },
    message: { ts: '1.0' },
  });
  expect(Object.values(state.tasks).filter(reply.isVacation)).toHaveLength(1);
  expect(prompts).toHaveLength(1); // no second chat
  expect(ledger.items(task).filter((i) => i.kind === 'in')).toHaveLength(2);
  expect(ledger.items(task).length).toBe(before + 1);
  expect(reply.record().followed?.[keyOf(task)]).toBe(round);
  expect(sends).toHaveLength(1);
  expect(sends[0]).toContain('after your reply went');
});

test('a follow-up whose reply is flagged is held and asked of the person like any other', async () => {
  on({ vacation_until: new Date(Date.UTC(2030, 11, 20, 12)).toISOString() });
  const task = await aMessageFromAlex('can you confirm Monday?');
  chatOf();
  await draft(task, 'Monday works.');
  await hear(dm('Great. Can you sign the contract for it?'));
  await settle();
  answers.push(verdict('owner', { why: 'a contract only they can sign' }));
  await draft(task, 'Yes, I will sign it.');
  expect(waitingRow(task)).toBeDefined();
  expect(sentTo('D_U_ALEX').filter((m) => JSON.stringify(m).includes('I will sign it'))).toEqual([]);
});

test('a thanks after the reply went reaches the agent, which sends nothing', async () => {
  on();
  const task = await aMessageFromAlex('can you confirm Monday?');
  const sends = chatOf();
  await draft(task, 'Monday works.');
  await hear(dm('Thanks, that is perfect.'));
  await settle();
  expect(sends).toHaveLength(1);
  expect(sends[0]).toContain('Thanks, that is perfect.');
  await agentSends(task, [{ type: 'no_action', why: 'only thanks' }]);
  await review();
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(events('vacation_sent')).toHaveLength(1);
});

test('a follow-up in a channel thread long after the gap goes back into the same case', async () => {
  on();
  user.rootUser = OWNER;
  await hear(inChannel(`<@${OWNER}> can you check the banner?`, { ts: '5.0002' }));
  await settle();
  const task = theTask();
  const sends = chatOf();
  await draft(task, 'The banner is on the list.');
  const conv = Object.keys(reply.record().replied)[0] ?? '';
  reply.record().replied[conv] = Date.now() - VACATION_REPLY_GAP_MS - 1;
  await hear(inChannel('It shows now. Could you make the two logos the same size?', { thread_ts: '5.0002' }));
  await settle();
  expect(prompts).toHaveLength(1);
  expect(sends).toHaveLength(1);
  expect(sends[0]).toContain('Could you make the two logos the same size?');
  await draft(task, 'The logos are the same size now.');
  expect(sentTo(PICKED).filter((m) => JSON.stringify(m).includes('The logos are the same size now.'))).toHaveLength(1);
});

test('a different person in the thread inside the gap is held back, and after it joins the same case and chat', async () => {
  on();
  user.rootUser = OWNER;
  await hear(inChannel(`<@${OWNER}> can you check the banner?`, { ts: '6.0002' }));
  await settle();
  const task = theTask();
  const sends = chatOf();
  await draft(task, 'The banner is on the list.');
  await hear(inChannel('And the footer too?', { thread_ts: '6.0002', user: 'U_ALI' }));
  await settle();
  expect(prompts).toHaveLength(1);
  expect(sends).toEqual([]);
  expect(events('vacation_skipped')[0]?.detail).toContain('answered a moment ago');
  // the gap over, that person's message joins the thread's one case and chat: no case of its own
  const conv = Object.keys(reply.record().replied)[0] ?? '';
  reply.record().replied[conv] = Date.now() - VACATION_REPLY_GAP_MS - 1;
  await hear(inChannel('And the footer too?', { thread_ts: '6.0002', user: 'U_ALI' }));
  await settle();
  expect(vacationTasks()).toHaveLength(1);
  expect(prompts).toHaveLength(1); // no second chat
  expect(sends).toHaveLength(1);
  expect(sends[0]).toContain('And the footer too?');
  expect(threadCase(PICKED, '6.0002')).toBe(task);
  expect(ledger.items(task).filter((i) => i.kind === 'in' && i.by === 'U_ALI')).toHaveLength(1);
  // their reply is theirs: checked on its own, and posted in the thread they wrote in, never to the first sender
  await agentSends(task, [say('The footer is on the list too.', { to: 'Ali' })]);
  await review();
  const toAli = sentTo(PICKED).filter((m) => JSON.stringify(m).includes('The footer is on the list too.'));
  expect(toAli).toHaveLength(1);
  expect(toAli[0]?.thread_ts).toBe('6.0002');
  expect(sentTo(PICKED).filter((m) => JSON.stringify(m).includes('The banner is on the list.'))).toHaveLength(1);
  expect(ledger.items(task).filter((i) => i.asker === 'U_ALI' && i.state === 'sent')).toHaveLength(1);
});

const vacationTasks = (): Task[] => Object.values(state.tasks).filter(reply.isVacation);

test('a question after an away note is a new case with a real reply, whatever the gap says', async () => {
  on();
  firstLooks.push('{"trivial": true}');
  await hear(dm('are you around?'));
  await settle();
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  await hear(dm('and could you confirm Tuesday?'));
  await settle();
  expect(events('vacation_skipped')).toEqual([]);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('and could you confirm Tuesday?');
  const tasks = vacationTasks();
  expect(tasks).toHaveLength(2);
  await draft(tasks[1] as Task, 'Tuesday works.');
  expect(sentTo('D_U_ALEX')).toHaveLength(2);
  expect(JSON.stringify(sentTo('D_U_ALEX')[1])).toContain('Tuesday works.');
});

test('a plain thanks after an away note gets a look, and is left alone with its whole text noted', async () => {
  on();
  firstLooks.push('{"trivial": true}', '{"trivial": true}');
  await hear(dm('are you around?'));
  await settle();
  await hear(dm('ok, thanks for letting me know'));
  await settle();
  expect(looked).toHaveLength(2);
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  expect(events('vacation_skipped').at(-1)?.detail).toContain('ok, thanks for letting me know');
});

test('a reply more than a day old is a new topic: a new case, not a follow-up', async () => {
  on();
  const task = await aMessageFromAlex('can you confirm Monday?');
  const sends = chatOf();
  await draft(task, 'Monday works.');
  const old = Date.now() - VACATION_FOLLOW_UP_MS - 1;
  for (const it of ledger.items(task)) it.updated = old;
  reply.record().replied[Object.keys(reply.record().replied)[0] ?? ''] = old;
  await hear(dm('can you confirm the budget?'));
  await settle();
  expect(sends).toEqual([]);
  expect(vacationTasks()).toHaveLength(2);
});

// The person's own user posts what the companion sends in a direct message: a follow-up after it is not "you answered".
async function withOwnReplyInHistory(recorded: boolean): Promise<void> {
  on();
  const task = await aMessageFromAlex('can you confirm Monday?');
  const sends = chatOf();
  const original = bot.chat.postMessage;
  bot.chat.postMessage = async (kw) => ({ ...(await original(kw)), ts: '9999.0001' });
  try {
    await draft(task, 'Monday works.');
  } finally {
    bot.chat.postMessage = original;
  }
  if (!recorded) delete reply.record().own;
  const marked = recorded ? 'Monday works.' : `${VACATION_MARKER} On Sam's behalf while they're away:\nMonday works.`;
  spyOn(user.conversations, 'history').mockResolvedValue({
    ok: true,
    messages: [{ user: OWNER, ts: '9999.0001', text: marked }],
  });
  await hear(dm('Thanks. Could you also confirm Tuesday?'));
  await settle();
  expect(events('vacation_skipped')).toEqual([]);
  expect(sends).toHaveLength(1);
  expect(sends[0]).toContain('Could you also confirm Tuesday?');
}

test("a follow-up after the companion's own direct reply is not you already answered: its recorded ts", () =>
  withOwnReplyInHistory(true));

test('without a recorded ts the marker line tells the same', () => withOwnReplyInHistory(false));

test('a message the person really typed after the request is still you already answered', async () => {
  on();
  const task = await aMessageFromAlex('can you confirm Monday?');
  chatOf();
  await draft(task, 'Monday works.');
  spyOn(user.conversations, 'history').mockResolvedValue({
    ok: true,
    messages: [{ user: OWNER, ts: '9999.0001', text: 'I will take it from here' }],
  });
  await hear(dm('Thanks. Could you also confirm Tuesday?'));
  await settle();
  expect(events('vacation_skipped')[0]?.detail).toContain('you already answered');
});

test('the events keep the whole message, not its first sentence, and the newest part when it is long', async () => {
  on();
  const ask = 'Could you adjust the logo sizes so they look balanced?';
  await hear(dm(`Thanks, the logo is showing now. ${ask}`));
  await settle();
  expect(events('vacation_seen')[0]?.title).toContain(ask);
  expect(events('vacation_seen')[0]?.detail).toContain(ask);
  // left alone: in a place turned off
  on({ vacation_off: [PICKED] });
  await hear(inChannel(`<@${OWNER}> Thanks, that works. ${ask}`, { user: 'U_ALI' }));
  expect(events('vacation_skipped')[0]?.title).toContain(ask);
  expect(events('vacation_skipped')[0]?.detail).toContain(ask);
  const tail = `${'filler words. '.repeat(60)}The real question is here?`;
  await hear(inChannel(`<@${OWNER}> ${tail}`, { user: 'U_ALI' }));
  const long = events('vacation_skipped')[1];
  expect(long?.title).toContain('The real question is here?');
  expect(String(long?.title).startsWith('Ali: …')).toBe(true);
  expect(String(long?.title).length).toBeLessThan(500);
});

// --- a message to the companion itself ---------------------------------------------------------------------------------------

const TAG = (): string => `<@${slack().botUser()}>`;
const tagged = (text: string, over: Json = {}): Json =>
  inChannel(`${TAG()} ${text}`, { channel: 'C_ELSEWHERE', ...over });

test('a person who may not give work tags the companion in any channel: a message for the person, places or not', async () => {
  on({ vacation_off: ['dms', 'C_ELSEWHERE'] }); // both turned off
  await receive(routing.route, tagged('can you check the deploy?', { ts: '820.0002' }), true);
  expect(pending()).toHaveLength(1);
  expect(events('vacation_skipped')).toEqual([]);
  await settle();
  const task = theTask();
  expect(prompts[0]).toContain('can you check the deploy?');
  expect(prompts[0]).not.toContain(TAG());
  await draft(task, 'I will look at it on Monday.');
  const there = sentTo('C_ELSEWHERE').filter((m) => JSON.stringify(m).includes('I will look at it on Monday.'));
  expect(there).toHaveLength(1);
  expect(there[0]?.['thread_ts']).toBe('820.0002');
  expect(String(there[0]?.text).startsWith(VACATION_MARKER)).toBe(true);
  expect(events('vacation_seen')[0]?.detail).toContain('"scope":"bot"');
});

test('the same message to the companion from an allowed person is a normal task, never the vacation process', async () => {
  on({ access: ['U_ALEX'] });
  await receive(routing.route, tagged('can you check the deploy?', { ts: '830.0002' }), true);
  await settle();
  expect(pending()).toEqual([]);
  expect(Object.values(state.tasks).filter(reply.isVacation)).toEqual([]);
  expect(Object.values(state.tasks).some((t) => t.party?.user === 'U_ALEX')).toBe(true);
  expect(looked).toEqual([]);
});

test('the person tagging the companion is always a normal task', async () => {
  on();
  await receive(routing.route, tagged('check the deploy', { ts: '840.0002', user: OWNER }), true);
  await settle();
  expect(pending()).toEqual([]);
  expect(Object.values(state.tasks).filter(reply.isVacation)).toEqual([]);
  expect(looked).toEqual([]);
  expect(Object.values(state.tasks)).toHaveLength(1);
});

test("a direct message to the companion from a person who may not give work is answered for the person; an allowed person's is a task", async () => {
  spyOn(requests, 'ownDm').mockImplementation((ch) => Promise.resolve(ch === 'D_LEAFY_ALEX' || ch === 'D_LEAFY_ALI'));
  on({ access: ['U_ALI'] });
  await hear(dm('can you help me with the release?', { channel: 'D_LEAFY_ALEX' }));
  expect(pending()).toHaveLength(1);
  await settle();
  const task = theTask();
  expect(prompts[0]).toContain('can you help me with the release?');
  await draft(task, 'I will pass this on.');
  expect(sentTo('D_U_ALEX')).toHaveLength(1);
  prompts = [];
  await hear(dm('and me?', { channel: 'D_LEAFY_ALI', user: 'U_ALI' }));
  expect(pending()).toEqual([]);
  expect(Object.values(state.tasks).filter(reply.isVacation)).toHaveLength(1); // still only the first
});

// --- what the companion already does comes first ------------------------------------------------------------------------

// Routes the same messages with vacation mode on and then off; what the companion did with each, as calls.
async function routedWith(vacationOn: boolean, messages: Json[]): Promise<{ calls: string[]; pending: number }> {
  const calls: string[] = [];
  spyOn(reviews, 'fromSlack').mockImplementation((_ch, _tts, ts, text, opts) => {
    if (!text.includes('github.com')) return Promise.resolve(false);
    calls.push(`review ${ts} by ${opts?.by ?? ''}`);
    return Promise.resolve(true);
  });
  spyOn(tasks, 'start').mockImplementation((_ch, _tts, ts, text, _elsewhere, guest) => {
    calls.push(`task ${ts} ${text} for ${guest ?? ''}`);
    return Promise.resolve();
  });
  setSettings({ vacation: vacationOn, review_requests: 'team', access: ['U_ALI'] });
  for (const m of messages) await receive(routing.route, m, true);
  await settled();
  return { calls, pending: pending().length };
}

test('a review request routes exactly as with vacation mode off, and an allowed persons task too', async () => {
  const messages = (): Json[] => [
    tagged('please review https://github.com/acme/app/pull/12', { ts: '860.0002', user: 'U_ALEX' }), // may ask for reviews
    tagged('fix the login bug', { ts: '861.0002', user: 'U_ALI' }), // allowed: a task
    tagged('and the footer', { ts: '862.0002', user: OWNER }), // the person: a task
  ];
  const off = await routedWith(false, messages());
  expect(off.calls).toHaveLength(3);
  expect(off.calls[0]).toContain('review 860.0002 by U_ALEX');
  mock.restore();
  await fresh();
  delete state.vacation;
  await knowName(OWNER);
  await knowName('U_ALI');
  const on = await routedWith(true, messages());
  expect(on.calls).toEqual(off.calls);
  expect(on.pending).toBe(0); // none of them is vacation's
  expect(Object.values(state.tasks).filter(reply.isVacation)).toEqual([]);
});

test('with vacation mode off, a tag of the companion is not the vacation process', async () => {
  setSettings({ vacation: false });
  await receive(routing.route, tagged('hello', { ts: '850.0002' }), true);
  expect(pending()).toEqual([]);
});

// --- rate limit -----------------------------------------------------------------------------------------------------

test("the gap keeps another person's message from opening a second case in a conversation just answered", async () => {
  on();
  await hear(inChannel(`<@${OWNER}> can you review the deploy?`, { ts: '740.0002' }));
  await settle();
  await draft(theTask(), 'Back Monday.');
  prompts = [];
  const sends = chatOf();
  await hear(inChannel(`<@${OWNER}> and the config?`, { user: 'U_ALI', ts: '741.0002', thread_ts: '740.0002' }));
  await settle();
  expect(prompts).toEqual([]);
  expect(events('vacation_skipped').some((e) => e.detail?.includes('answered a moment ago'))).toBe(true);
  // the gap over, the next message is answered again
  const conv = Object.keys(reply.record().replied)[0] ?? '';
  reply.record().replied[conv] = Date.now() - VACATION_REPLY_GAP_MS - 1;
  await hear(inChannel(`<@${OWNER}> and the docs?`, { user: 'U_ALI', ts: '742.0002', thread_ts: '740.0002' }));
  await settle();
  expect(prompts).toEqual([]); // the thread's chat carries on, no second chat starts
  expect(sends).toHaveLength(1);
  expect(sends[0]).toContain('and the docs?');
});

// --- channels -------------------------------------------------------------------------------------------------------

test('a channel mention is answered in its thread by the companion, never in a direct message', async () => {
  on();
  await hear(inChannel(`<@${OWNER}> can you review the deploy?`, { ts: '700.0002' }));
  await settle();
  const task = theTask();
  await draft(task, 'I will look on Monday.');
  expect(sentTo('D_U_ALEX')).toEqual([]);
  const there = sentTo(PICKED).filter((m) => JSON.stringify(m).includes('I will look on Monday.'));
  expect(there).toHaveLength(1);
  expect(there[0]?.['thread_ts']).toBe('700.0002');
  expect(String(there[0]?.text).startsWith(VACATION_MARKER)).toBe(true);
});

test('a channel the companion cannot post in is never answered by direct message', async () => {
  on();
  await hear(inChannel(`<@${OWNER}> can you review?`, { ts: '710.0002' }));
  await settle();
  const task = theTask();
  const original = bot.chat.postMessage;
  bot.chat.postMessage = async (kw) => {
    if (kw.channel === PICKED) throw new Error('not_in_channel');
    return original(kw);
  };
  try {
    await draft(task, 'I will look on Monday.');
  } finally {
    bot.chat.postMessage = original;
  }
  expect(sentTo('D_U_ALEX')).toEqual([]);
  expect(events('vacation_failed')).toHaveLength(1);
});

// --- no leak --------------------------------------------------------------------------------------------------------

test('two conversations are two cases, each prompt holds only its own words', async () => {
  on();
  await hear(dm('the code word is tangerine', { user: 'U_ALEX' }));
  await hear(dm('the code word is walnut', { user: 'U_ALI', channel: 'G_ALI', channel_type: 'mpim', ts: '300.0001' }));
  await settle();
  expect(prompts).toHaveLength(2);
  const a = prompts.find((p) => p.includes('tangerine')) ?? '';
  const b = prompts.find((p) => p.includes('walnut')) ?? '';
  expect(a).toContain('tangerine');
  expect(a).not.toContain('walnut');
  expect(b).toContain('walnut');
  expect(b).not.toContain('tangerine');
});

// --- the end --------------------------------------------------------------------------------------------------------

test('it switches itself off at the end date and tells the person what came in', async () => {
  on({ vacation_until: IN_AN_HOUR() });
  await hear(dm('are you around?'));
  await settle();
  expect(reply.record().active).toBe(true);
  setSettings({ vacation: true, vacation_until: new Date(Date.now() - 1000).toISOString() });
  vacation.tick();
  await settled();
  expect(config.setting('vacation')).toBe(false);
  expect(reply.record().active).toBe(false);
  // the closing digest is written by a turn of its own, on the standard tier, from what came in
  const digestTask = Object.values(state.tasks).find(digest.isDigest);
  if (!digestTask) throw new Error('no digest turn was started');
  expect(startedOn.at(-1)).toBe('standard');
  expect(prompts.at(-1)).toContain('closing summary of the whole time away');
  expect(prompts.at(-1)).toContain('1 conversation · 1 still being answered'); // its reply was not made yet
  await agentSends(digestTask, [{ type: 'message', to: 'digest', text: '**Needs you**\n- nothing' }]);
  expect(sentTo('D_OWNER').some((m) => JSON.stringify(m).includes('While you were away'))).toBe(true);
});

// --- one case and one chat per thread ----------------------------------------------------------------------------------

// The owner tags the companion in a thread: that task is the thread's one case, with its chat.
async function anOwnerTaggedThread(ts: string) {
  on();
  user.rootUser = OWNER;
  const sends = chatOf();
  const owned = spyOn(t3, 'startThread').mockResolvedValue(['T_OWNER', '']);
  await receive(routing.route, inChannel(`${TAG()} look at the banner`, { user: OWNER, ts }), true);
  await settle();
  const task = state.tasks[key(PICKED, ts)];
  if (!task) throw new Error('the owner tag started no task');
  expect(task.thread).toBe('T_OWNER');
  owned.mockClear();
  sends.length = 0;
  return { task, sends, owned };
}

// A thread the vacation case of Ali's message started, answered, and past its gap: another sender's message in it is hosted.
async function aThreadOfAli(ts: string, answered = true) {
  on();
  user.rootUser = OWNER;
  await hear(inChannel(`<@${OWNER}> can you check the banner?`, { ts, user: 'U_ALI' }));
  await settle();
  const task = theTask();
  const sends = chatOf();
  if (answered) {
    await draft(task, 'The banner is on the list.', { to: 'Ali' });
    const conv = Object.keys(reply.record().replied)[0] ?? '';
    reply.record().replied[conv] = Date.now() - VACATION_REPLY_GAP_MS - 1;
  }
  sends.length = 0;
  advised.length = 0;
  return { task, sends };
}

// What went into the picked channel as a vacation reply, except the one answering Ali that `aThreadOfAli` sent.
const markedBesidesAli = (): Json[] =>
  sentTo(PICKED).filter(
    (m) => String(m.text).startsWith(VACATION_MARKER) && !JSON.stringify(m).includes('The banner is on the list.'),
  );

test("an owner-tagged thread then a vacation message in it: a vacation case and chat of its own, the owner's chat never hears it", async () => {
  const { task, owned } = await anOwnerTaggedThread('61.0002');
  machine.endTurn(task, 'answered');
  const toChats: [string, string][] = [];
  spyOn(t3, 'send').mockImplementation((tid, msg) => {
    toChats.push([tid, msg]);
    return Promise.resolve({ ok: true });
  });
  owned.mockImplementation((_project, _title, prompt) => {
    prompts.push(prompt);
    return Promise.resolve(['T_VAC', '']);
  });
  await hear(inChannel('is the banner done?', { thread_ts: '61.0002' }));
  await settle();
  expect(toChats.filter(([tid]) => tid === 'T_OWNER')).toEqual([]);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('is the banner done?');
  expect(vacationTasks()).toHaveLength(1);
  const kase = theTask();
  expect(kase).not.toBe(task);
  expect(kase.thread).toBe('T_VAC');
  expect(ledger.items(task).filter((i) => i.kind === 'in' && i.by === 'U_ALEX')).toEqual([]);
  expect(reply.record().hosted?.[keyOf(task)]).toBeUndefined();
  await hear(inChannel('and the footer?', { thread_ts: '61.0002' })); // a later message finds the vacation case
  await settle();
  expect(vacationTasks()).toHaveLength(1);
  expect(toChats.filter(([tid]) => tid === 'T_OWNER')).toEqual([]);
});

test("another sender's message in a thread whose vacation case answered Ali joins that case and chat, no second case", async () => {
  const { task, sends } = await aThreadOfAli('61.0003');
  await hear(inChannel('is the banner done?', { thread_ts: '61.0003' }));
  await settle();
  expect(prompts).toHaveLength(1); // no second chat
  expect(vacationTasks()).toHaveLength(1);
  expect(sends).toHaveLength(1);
  expect(sends[0]).toContain('is the banner done?');
  expect(sends[0]).toContain('"to": "Alex"');
  expect(threadCase(PICKED, '61.0003')).toBe(task);
  expect(ledger.items(task).filter((i) => i.kind === 'in' && i.by === 'U_ALEX')).toHaveLength(1);
  expect(reply.record().hosted?.[keyOf(task)]?.['U_ALEX']).toMatchObject({ ch: PICKED, thread: '61.0003' });
});

test("a hosted sender's reply goes through the vacation check and is posted in the thread they wrote in", async () => {
  const { task } = await aThreadOfAli('63.0002');
  await hear(inChannel('is the banner done?', { thread_ts: '63.0002' }));
  await settle();
  await draft(task, 'It is on the list for Monday.');
  expect(advised).toHaveLength(1);
  expect(advised[0]).toContain('is the banner done?');
  const out = sentTo(PICKED).filter((m) => JSON.stringify(m).includes('It is on the list for Monday.'));
  expect(out).toHaveLength(1);
  expect(out[0]?.thread_ts).toBe('63.0002');
  expect(String(out[0]?.text).startsWith(`${VACATION_MARKER} On Sam's behalf while they're away:`)).toBe(true);
  expect(sentTo('D_U_ALEX')).toEqual([]);
  expect(events('vacation_sent')).toHaveLength(2); // Ali's answer and this one
  const item = ledger.items(task).find((i) => i.kind === 'message' && i.asker === 'U_ALEX');
  expect(item?.state).toBe('sent');
});

test("a hosted sender's reply only the owner can decide is held in the case's own place, and the case's own work is not touched", async () => {
  const { task } = await aThreadOfAli('64.0002');
  await hear(inChannel('can you sign the contract?', { thread_ts: '64.0002' }));
  await settle();
  answers.push(verdict('owner', { why: 'a contract only they can sign' }));
  await draft(task, 'Yes, I will sign it.');
  expect(sentTo(PICKED).filter((m) => JSON.stringify(m).includes('I will sign it'))).toEqual([]);
  const row = waitingRow(task);
  expect(row?.title).toContain('Alex');
  expect(row?.body).toContain('Yes, I will sign it.');
  await click('reply_skip');
  expect(waitingRow(task)).toBeUndefined();
  expect(sentTo(PICKED).filter((m) => JSON.stringify(m).includes('I will sign it'))).toEqual([]);
  expect(machine.party(task).kind).toBe('errand');
});

test("Change it on a hosted sender's held reply: the owner's next message in the case's DM thread goes to the agent, never to the sender", async () => {
  const { task } = await aThreadOfAli('65.0002');
  await hear(inChannel('can you sign the contract?', { thread_ts: '65.0002' }));
  await settle();
  answers.push(verdict('owner', { why: 'a contract only they can sign' }));
  await draft(task, 'Yes, I will sign it.');
  expect(JSON.stringify(sentTo('D_OWNER'))).toContain('Yes, I will sign it.'); // for the owner alone, not in the thread
  expect(task.thread_ts).toBeTruthy(); // the case's thread in the owner's DM
  const told = toldAgent();
  await click('reply_change');
  const mine = { channel: 'D_OWNER', channel_type: 'im', ts: '901.0001', thread_ts: task.thread_ts, user: OWNER };
  await receive(routing.route, { ...mine, text: INSTRUCTION }, false);
  await settled();
  expect(told).toHaveLength(1);
  expect(told[0]).toContain(INSTRUCTION);
  expect(ledger.items(task).find((i) => i.asker === 'U_ALEX' && i.kind === 'message')?.state).toBe('replaced');
  expect(waitingRow(task)).toBeUndefined();
  expect(sentTo(PICKED).filter((m) => JSON.stringify(m).includes(INSTRUCTION))).toEqual([]);
  expect(sentTo('D_U_ALEX')).toEqual([]);
});

test("a hosted sender's draft that gets a fix goes back into the case chat about that sender, and the repaired draft with its file reaches their thread", async () => {
  const { task } = await aThreadOfAli('66.0002');
  await hear(inChannel('is the banner fixed?', { thread_ts: '66.0002' }));
  await settle();
  saved(task, 'after.png');
  const told = agentHears();
  answers.push(verdict('fix', { why: 'it promises the screenshots separately' }));
  await draft(task, 'Fixed. I will share the screenshots separately.');
  await turnEnds(task);
  expect(told).toHaveLength(1);
  expect(told[0]).toContain('sent it back');
  expect(told[0]).toContain('Alex');
  expect(told[0]).toContain('it promises the screenshots separately');
  // nothing went to them, nobody was asked, and the mark is that sender's own
  expect(markedBesidesAli()).toEqual([]);
  expect(waitingRow(task)).toBeUndefined();
  expect(reply.record().corrected?.[`${keyOf(task)}~U_ALEX`]).toBe(true);
  expect(reply.record().corrected?.[keyOf(task)]).toBeUndefined();
  expect(ledger.items(task).find((i) => i.asker === 'U_ALEX' && i.kind === 'message')?.state).toBe('replaced');
  // the repaired draft, with the file, is checked again and goes to their thread
  await draft(task, 'Fixed, here is the screenshot.', { files: ['after.png'], to: 'Alex' });
  const out = markedBesidesAli();
  expect(out).toHaveLength(1);
  expect(out[0]?.thread_ts).toBe('66.0002');
  expect(JSON.stringify(out[0])).toContain('Fixed, here is the screenshot.');
  expect(uploadedTo(PICKED)).toHaveLength(1);
  expect(told).toHaveLength(1);
  expect(reply.record().corrected?.[`${keyOf(task)}~U_ALEX`]).toBeUndefined();
});

test('a silent fix on a hosted sender gives that sender the away note in their thread, and a sender already answered none', async () => {
  const { task } = await aThreadOfAli('67.0002');
  await hear(inChannel('is the banner fixed?', { thread_ts: '67.0002' }));
  await settle();
  agentHears();
  answers.push(verdict('fix', { why: 'drop the promise' }));
  await draft(task, 'They will sort out the vendor contact when back.');
  expect(markedBesidesAli()).toEqual([]);
  await fixTurnEnds(task);
  const out = markedBesidesAli();
  expect(out).toHaveLength(1);
  expect(out[0]?.thread_ts).toBe('67.0002');
  expect(JSON.stringify(out[0])).not.toContain('vendor contact');
  expect(ledger.items(task).findLast((i) => i.asker === 'U_ALEX' && i.kind === 'message')?.state).toBe('sent');
  expect(reply.record().corrected?.[`${keyOf(task)}~U_ALEX`]).toBeUndefined();
});

test('a vacation message while the thread chat runs a turn queues like any follow-up, in the same chat', async () => {
  const { task, sends } = await aThreadOfAli('62.0002', false);
  expect(machine.running(task)).toBe(true);
  await hear(inChannel('is the banner done?', { thread_ts: '62.0002' }));
  await settle();
  expect(prompts).toHaveLength(1); // no second chat
  expect(vacationTasks()).toHaveLength(1);
  expect(pending()).toEqual([]); // taken up at once: it does not wait, and its request times are untouched
  expect(ledger.items(task).filter((i) => i.kind === 'in' && i.by === 'U_ALEX')).toHaveLength(1);
  expect(sends.length).toBeLessThanOrEqual(1);
});

test('a vacation case first, then a tag in its thread: the tag goes to that case, no new task or chat', async () => {
  on();
  user.rootUser = OWNER;
  await hear(inChannel(`<@${OWNER}> can you check the banner?`, { ts: '902.0002' }));
  await settle();
  const kase = theTask();
  expect(threadCase(PICKED, '902.0002')).toBe(kase);
  const follows: [Task, string, string][] = [];
  spyOn(tasks, 'followUp').mockImplementation((task, text, _files, _ts, place) => {
    follows.push([task, text, place]);
    return Promise.resolve();
  });
  const before = Object.keys(state.tasks);
  await receive(routing.route, inChannel(`${TAG()} please do it`, { user: OWNER, thread_ts: '902.0002' }), true);
  await settle();
  expect(follows.map(([task]) => task)).toEqual([kase]);
  expect(follows[0]?.[2]).toBe('source'); // answered in the thread the owner tagged in, not the errand's DM thread
  expect(Object.keys(state.tasks)).toEqual(before);
  expect(prompts).toHaveLength(1);
});

// A vacation case follows a colleague's channel thread; a teammate who may give work tags the companion there.
async function aTeammateTagsInTheCase(ts: string, ask: string) {
  on({ access: ['U_ALI'] });
  user.rootUser = OWNER;
  await hear(inChannel(`<@${OWNER}> can you check the banner?`, { ts }));
  await settle();
  const task = theTask();
  const sends = chatOf();
  await receive(routing.route, inChannel(`${TAG()} ${ask}`, { user: 'U_ALI', thread_ts: ts }), true);
  await settle();
  return { task, sends };
}
const GIFTS = 'give me permission to the gifts page';
const noteForOwner = 'Ali is asking for permission to the gifts page. Granting access is your decision.';
const publicPosts = (ts: string, text: string): Json[] =>
  sentTo(PICKED).filter((m) => m['thread_ts'] === ts && JSON.stringify(m).includes(text));

test("a teammate's tag in a vacation case's channel thread: the turn is told that thread is public, and what to send where", async () => {
  const { task, sends } = await aTeammateTagsInTheCase('910.0002', GIFTS);
  expect(machine.turn(task)).toMatchObject({ by: 'colleague', place: 'source', who: 'U_ALI' });
  const told = sends.find((s) => s.includes(GIFTS)) ?? '';
  expect(told).toContain('Ali:');
  expect(told).toContain('in a thread others read (the channel thread this conversation came from)');
  expect(told).toContain('everyone in that thread reads it');
  expect(told).toContain(
    '"to": "thread" posts in that public thread, so it is refused unless the item says it is a public reply',
  );
  expect(told).toContain('"to": "owner"');
  expect(told).toContain('"to": "Ali"');
  expect(told).toContain('"to": "thread", "public": true');
  expect(told).toContain(`is sent to ${chat.name(OWNER)} as an "approval"`);
  expect(told).toContain('one short line that you are checking with');
});

test('the same turn answering the owner with "thread" posts nothing in the channel, and the receipt says why', async () => {
  const { task } = await aTeammateTagsInTheCase('911.0002', GIFTS);
  await agentSends(task, [{ type: 'message', to: 'thread', text: noteForOwner }]);
  const item = ledger.items(task).findLast((i) => i.kind === 'message');
  expect(item?.state).toBe('refused');
  expect(item?.note).toContain('"thread" here is the public thread where Ali asked');
  expect(item?.note).toContain('add "public": true');
  expect(item?.note).toContain('write "owner" for a note to');
  expect(publicPosts('911.0002', 'Granting access')).toEqual([]);
  expect(JSON.stringify(bot.messages)).not.toContain('Granting access');
});

test('the same turn answering everyone with "thread" and "public": true posts the reply in the channel thread', async () => {
  const { task } = await aTeammateTagsInTheCase('914.0002', GIFTS);
  await agentSends(task, [{ type: 'message', to: 'thread', public: true, text: 'I am checking this.' }]);
  expect(ledger.items(task).findLast((i) => i.kind === 'message')?.state).toBe('sent');
  expect(publicPosts('914.0002', 'I am checking this.')).toHaveLength(1);
});

test('the same turn: a note "to": "owner" goes to the owner\'s DM thread, and a reply by name goes to that person, not the channel', async () => {
  const { task } = await aTeammateTagsInTheCase('912.0002', GIFTS);
  await agentSends(task, [
    { type: 'message', to: 'owner', text: noteForOwner },
    { type: 'message', to: 'Ali', text: 'I am checking this with them.' },
  ]);
  const items = ledger.items(task).filter((i) => i.kind === 'message');
  expect(items.at(-2)?.state).toBe('sent');
  expect(items.at(-1)).toMatchObject({ to: 'people', label: 'Ali' }); // a person's DM: the case's rules hold it for the owner's OK
  expect(items.at(-1)?.state).toBe('awaiting_owner');
  const owners = sentTo('D_OWNER').filter((m) => JSON.stringify(m).includes('Granting access'));
  expect(owners).toHaveLength(1);
  expect(owners[0]?.['thread_ts']).toBe(task.case?.private.ts);
  expect(publicPosts('912.0002', 'Granting access')).toEqual([]);
  expect(publicPosts('912.0002', 'I am checking this')).toEqual([]);
});

test('the owner tagging in the same thread still answers there with "thread"', async () => {
  on();
  user.rootUser = OWNER;
  await hear(inChannel(`<@${OWNER}> can you check the banner?`, { ts: '913.0002' }));
  await settle();
  const task = theTask();
  chatOf();
  await receive(
    routing.route,
    inChannel(`${TAG()} please say when it is done`, { user: OWNER, thread_ts: '913.0002' }),
    true,
  );
  await settle();
  expect(machine.turn(task)).toMatchObject({ by: 'owner', place: 'source' });
  await agentSends(task, [{ type: 'message', to: 'thread', text: 'It is done.' }]);
  expect(ledger.items(task).findLast((i) => i.kind === 'message')?.state).toBe('sent');
  expect(publicPosts('913.0002', 'It is done.')).toHaveLength(1);
});

test('a thread whose chat was settled and a new tag: the same chat is written to, no new one', async () => {
  on();
  user.rootUser = OWNER;
  const sends = chatOf();
  const owned = spyOn(t3, 'startThread').mockResolvedValue(['T_OWNER', '']);
  await receive(routing.route, inChannel(`${TAG()} look at the banner`, { user: OWNER, ts: '903.0002' }), true);
  await settle();
  const task = state.tasks[key(PICKED, '903.0002')];
  if (task) machine.endTurn(task, 'answered');
  owned.mockClear();
  sends.length = 0;
  await receive(routing.route, inChannel(`${TAG()} and the footer`, { user: OWNER, thread_ts: '903.0002' }), true);
  await settle();
  expect(owned).not.toHaveBeenCalled();
  expect(Object.values(state.tasks)).toHaveLength(1);
  expect(sends).toHaveLength(1);
  expect(sends[0]).toContain('and the footer');
});

test('a thread that already has two cases: the one whose turn runs is its case, else the oldest', async () => {
  on();
  user.rootUser = OWNER;
  await hear(inChannel(`<@${OWNER}> can you check the banner?`, { ts: '904.0002' }));
  await settle();
  const kase = theTask();
  const old = aTask({
    running: false,
    extra: { channel: PICKED, thread_ts: '904.0002', thread: 'T_OLD', start: '2000-01-01T00:00:00Z' },
  });
  expect(machine.running(kase)).toBe(true);
  expect(threadCase(PICKED, '904.0002')).toBe(kase);
  machine.endTurn(kase, 'answered');
  expect(threadCase(PICKED, '904.0002')).toBe(old);
});

// --- the switch -----------------------------------------------------------------------------------------------------

test('turning it on needs the Slack user token', () => {
  spyOn(chat, 'actsAsOwnerAnywhere').mockReturnValue(false);
  expect(vacation.refusal({ vacation: true })).toContain('Slack user token');
  expect(vacation.refusal({ vacation: false })).toBe('');
});

test('turning it on needs an end date ahead; the places turned off never stop it, even all of them', () => {
  spyOn(chat, 'actsAsOwnerAnywhere').mockReturnValue(true);
  expect(vacation.refusal({ vacation: true })).toBe('');
  expect(vacation.refusal({ vacation: true, vacation_until: new Date(Date.now() - 1000).toISOString() })).toContain(
    'already passed',
  );
  expect(vacation.refusal({ vacation: true, vacation_off: ['dms', PICKED, 'C_ELSEWHERE'] })).toBe('');
});
