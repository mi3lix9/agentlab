import { OWNER, bot, chatsSettled, fresh, receive, setSettings } from '#tests/backend/support/companion/harness.ts';
import { beforeEach, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REMINDER_REPLY_VIA, TEAM_RUN_GAP_MS } from '@agentlab/core/vacation-rules';
import { outbox } from '#backend/src/features/outbox/index.ts';
import { COMP } from '#tests/backend/support/companion/env.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { chat } from '#backend/src/features/channels/index.ts';
import { routing } from '#backend/src/features/companions/index.ts';
import * as vacation from '#backend/src/features/cases/utils/vacation.ts';
import * as reply from '#backend/src/features/cases/utils/vacation-reply.ts';
import * as team from '#backend/src/features/cases/utils/vacation-team.ts';
import { vacationInfo } from '#backend/src/features/companions/utils/vacation.ts';
import {
  keyOf,
  ledger,
  machine,
  settled,
  state,
  taskIn,
  tasking,
  tasksSince,
  type Json,
  type Task,
} from '#backend/src/features/tasks/index.ts';
import { agentSends, knowName } from '#tests/backend/support/companion/helpers-decisions.ts';
import { aSnapshot } from '#tests/backend/support/companion/helpers-tasks.ts';
import { events as eventsTable, messages as messagesTable } from '@agentlab/platform/companion/tables';

const MON_10 = Date.parse('2026-12-14T10:00:00Z');
const SAT_10 = Date.parse('2026-12-19T10:00:00Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const TEAMMATES = ['U_ALI', 'U_BO'];
const OWNER_DM = 'D_OWNER';
let prompts: string[] = [];

function on(over: Json = {}): void {
  setSettings({
    vacation: true,
    vacation_team: TEAMMATES,
    vacation_matters: 'The release on the 20th must not slip. Payments first. Do not nag about docs.',
    github_people: [{ github: 'ali-dev', slack: 'U_ALI' }],
    ...over,
  });
  // the zones the Slack profiles would give: the owner's is the fallback for the team
  team.team().zones[OWNER] = 'UTC';
}

// An open pull request of Ali's, opened and last updated at the given times.
const pull = (n: number, created: string, updated: string, over: Json = {}): never =>
  ({
    id: `o/r#${n}`,
    repo: 'o/r',
    number: n,
    title: `Change ${n}`,
    url: `https://github.com/o/r/pull/${n}`,
    draft: false,
    author: 'Ali-Dev',
    avatar: '',
    labels: [],
    additions: 1,
    deletions: 1,
    created,
    updated,
    head: 'abc',
    ci: '',
    ...over,
  }) as never;

beforeEach(async () => {
  mock.restore();
  await fresh();
  setSystemTime(new Date(MON_10));
  delete state.vacation;
  state.pulls = [];
  COMP.db.delete(eventsTable).run();
  COMP.db.delete(messagesTable).run();
  for (const id of [OWNER, ...TEAMMATES]) await knowName(id);
  prompts = [];
  spyOn(t3, 'startThread').mockImplementation((_project, _title, prompt) => {
    prompts.push(prompt);
    return Promise.resolve(['T_TEAM', '']);
  });
});

const events = (kind: string) =>
  COMP.db
    .select()
    .from(eventsTable)
    .all()
    .filter((e) => e.kind === kind);
const sentTo = (channel: string): Json[] => bot.messages.filter((m) => m.channel === channel);
const theTask = (): Task => {
  const task = Object.values(state.tasks).find(team.isTeam);
  if (!task) throw new Error('no team look was started');
  return task;
};
const nudge = (to: string, keys: string[], over: Json = {}): Json => ({
  type: 'message',
  to,
  text: `PR waits for review (${keys.join(', ')})`,
  nudge: { keys, matters: 'The release must not slip', urgent: '' },
  ...over,
});

async function look(): Promise<Task> {
  vacation.tick();
  await settled();
  return theTask();
}

// --- when a look starts --------------------------------------------------------------------------------------------

test('a look starts while it is on, with a team, in working hours; its prompt holds the team, what matters and their PRs', async () => {
  on();
  state.pulls = [
    {
      id: 'o/r#7',
      repo: 'o/r',
      number: 7,
      title: 'Payments retry',
      url: 'https://github.com/o/r/pull/7',
      draft: false,
      author: 'Ali-Dev',
      avatar: '',
      labels: [],
      additions: 1,
      deletions: 1,
      created: new Date(MON_10 - 2 * DAY).toISOString(),
      updated: new Date(MON_10 - 2 * DAY).toISOString(),
      head: 'abc',
      ci: 'failing',
    },
  ];
  const task = await look();
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('The release on the 20th must not slip');
  expect(prompts[0]).toContain('U_ALI');
  expect(prompts[0]).toContain('U_BO');
  expect(prompts[0]).toContain('ali-dev');
  expect(prompts[0]).toContain('o/r#7');
  expect(prompts[0]).toContain('CI failing');
  expect(task.audit?.via).toBe('vacation team');
  expect(team.team().running).not.toBe('');
  expect(prompts[0]).not.toContain('stranger');
});

test('it does not start when off, without a team, outside hours, on a weekend, or inside the gap', async () => {
  setSettings({ vacation: false, vacation_team: TEAMMATES });
  expect(team.due(MON_10)).toBe(false);
  on({ vacation_team: [] });
  expect(team.due(MON_10)).toBe(false);
  on();
  expect(team.due(Date.parse('2026-12-14T20:00:00Z'))).toBe(false);
  expect(team.due(SAT_10)).toBe(false);
  expect(team.due(MON_10)).toBe(true);
  await look();
  setSystemTime(new Date(MON_10 + HOUR));
  expect(team.due(MON_10 + HOUR)).toBe(false);
  // a look still running is not started twice, and one ended is again after the gap
  team.team().running = '';
  expect(team.due(MON_10 + HOUR)).toBe(false);
  expect(team.due(MON_10 + TEAM_RUN_GAP_MS + 1000)).toBe(true);
});

test('the week is the teammates own: Sunday to Thursday in the Gulf, Monday to Friday elsewhere', () => {
  on();
  for (const id of TEAMMATES) team.team().zones[id] = 'Asia/Riyadh';
  const fri = Date.parse('2026-12-18T10:00:00+03:00');
  const sun = Date.parse('2026-12-20T10:00:00+03:00');
  expect(team.due(fri)).toBe(false);
  expect(team.due(sun)).toBe(true);
  for (const id of TEAMMATES) team.team().zones[id] = 'Europe/Berlin';
  expect(team.due(Date.parse('2026-12-18T10:00:00+01:00'))).toBe(true);
  expect(team.due(Date.parse('2026-12-20T10:00:00+01:00'))).toBe(false);
});

test('the prompt tells the agent to judge momentum from what it sees and to leave the moving alone, one message each', async () => {
  on();
  await look();
  const p = prompts[0] ?? '';
  expect(p).toContain('goals and criteria while they are away\nThe release on the 20th');
  expect(p).toContain('commits pushed');
  expect(p).toContain('status changes');
  expect(p).toContain('left alone');
  expect(p).toContain('One message per teammate at most');
  expect(p).toContain('one a day, in their working hours');
});

test('a look that finds everyone moving sends nothing', async () => {
  on();
  const task = await look();
  await agentSends(task, [{ type: 'no_action', why: 'everyone is moving toward the release' }]);
  expect(sentTo('D_U_ALI')).toEqual([]);
  expect(sentTo('D_U_BO')).toEqual([]);
  expect(events('vacation_team_nudged')).toHaveLength(0);
});

// --- what the owner is told ----------------------------------------------------------------------------------------

// The turn of the look ends as T3 shows it ended (`status`), with `asked` the question boxes it ended on.
async function end(task: Task, status = 'completed', asked: Json[] = []): Promise<void> {
  await tasking.finishTurn(task, { ...aSnapshot(status), last_done: null, asked });
  await settled();
}

const QUESTION = [
  { questions: [{ header: 'Question', question: 'Should I remind Ali about the release?', options: [] }] },
];

test('a look starts with nothing posted to the owner: no head, no thread, no message', async () => {
  on();
  const task = await look();
  expect(sentTo(OWNER_DM)).toEqual([]);
  expect(bot.messages).toEqual([]);
  expect(task.thread_ts).toBe('');
  expect(team.team().running).toBe(keyOf(task));
});

test('a look with no nudges posts nothing, deletes nothing, and settles its chat', async () => {
  on();
  const task = await look();
  await agentSends(task, [{ type: 'no_action', why: 'everyone is moving toward the release' }]);
  await end(task);
  expect(bot.messages).toEqual([]);
  expect(bot.updates).toEqual([]);
  expect(bot.deleted).toEqual([]);
  expect(chatsSettled).toEqual(['T_TEAM']);
  expect(events('vacation_team_run')).toHaveLength(1);
  expect(team.team().running).toBe('');
});

test('a look with nudges posts one summary to the owner, saying how many, and settles its chat', async () => {
  on();
  const task = await look();
  await agentSends(task, [nudge('U_ALI', ['a']), nudge('U_BO', ['b'])]);
  await end(task);
  const told = sentTo(OWNER_DM);
  expect(told).toHaveLength(1);
  expect(JSON.stringify(told[0])).toContain('Looked at the team: 2 reminders sent');
  expect(bot.deleted).toEqual([]);
  expect(task.thread_ts).not.toBe('');
  expect(chatsSettled).toEqual(['T_TEAM']);
});

test('a failed look posts one failure message, and its chat is settled like any finished one', async () => {
  on();
  const task = await look();
  await end(task, 'failed');
  const told = sentTo(OWNER_DM);
  expect(told).toHaveLength(1);
  expect(JSON.stringify(told[0])).toContain('The team look did not finish');
  expect(bot.deleted).toEqual([]);
  expect(chatsSettled).toEqual(['T_TEAM']);
});

test('the agent asking the owner mid-look opens the thread then, and the look stays open until it is answered', async () => {
  on();
  const task = await look();
  expect(sentTo(OWNER_DM)).toEqual([]);
  await end(task, 'completed', QUESTION);
  const told = sentTo(OWNER_DM);
  expect(told.some((m) => JSON.stringify(m).includes('Looking at the team'))).toBe(true); // the head, opened now
  expect(told.some((m) => JSON.stringify(m).includes('Should I remind Ali about the release?'))).toBe(true);
  expect(task.thread_ts).not.toBe('');
  expect(taskIn(task.channel, task.thread_ts)).toBe(task); // the owner's reply in the thread finds the look
  expect(bot.deleted).toEqual([]);
  expect(chatsSettled).toEqual([]);
});

test('an approval the agent asks for opens the thread for its card, and the look is not settled while it waits', async () => {
  on();
  const task = await look();
  await agentSends(task, [{ type: 'approval', action: 'Ping the whole team', details: 'x' }]);
  expect(task.thread_ts).not.toBe('');
  expect(ledger.pending(task, 'approval')).toHaveLength(1);
  expect(sentTo(OWNER_DM).filter((m) => JSON.stringify(m).includes('Looking at the team'))).toHaveLength(1);
  await end(task);
  expect(chatsSettled).toEqual([]);
});

test('when a thread is open already the summary changes its head instead of posting another', async () => {
  on();
  const task = await look();
  await agentSends(task, [nudge('U_ALI', ['a'])]);
  await end(task, 'completed', QUESTION);
  const head = task.thread_ts;
  const heads = sentTo(OWNER_DM).filter((m) => JSON.stringify(m).includes('Looking at the team')).length;
  expect(chatsSettled).toEqual([]);
  machine.beginTurn(task, 'owner', 'thread'); // the owner answered in the thread
  await end(task);
  expect(chatsSettled).toEqual(['T_TEAM']); // answered: nothing waits on the owner now
  expect(task.thread_ts).toBe(head);
  expect(sentTo(OWNER_DM).filter((m) => JSON.stringify(m).includes('Looking at the team'))).toHaveLength(heads);
  expect(bot.updates.some((m) => JSON.stringify(m).includes('Looked at the team: 1 reminder sent'))).toBe(true);
  expect(bot.updates.some((m) => JSON.stringify(m).includes('exact messages are under Sent'))).toBe(true);
  expect(bot.deleted).toEqual([]);
});

// --- what it may send ----------------------------------------------------------------------------------------------

test('a reminder that serves the instructions goes by the companions own DM, marked, with how to snooze, and is a case item', async () => {
  on();
  const task = await look();
  await agentSends(task, [nudge('U_ALI', ['pr:o/r#7:review'])]);
  const posted = sentTo('D_U_ALI');
  expect(posted).toHaveLength(1);
  const body = JSON.stringify(posted[0]);
  expect(body).toContain('behalf while they');
  expect(body).toContain('PR waits for review');
  expect(body).toContain('snooze');
  const item = ledger.items(task).find((i) => i.kind === 'message');
  expect(item?.state).toBe('sent');
  expect(item?.to).toBe('teammate');
  expect(item?.nudge?.keys).toEqual(['pr:o/r#7:review']);
  expect(events('vacation_team_nudged')).toHaveLength(1);
  // the one record of what went: who, the exact text as posted, and what produced it
  const [record, ...others] = COMP.db.select().from(messagesTable).all();
  expect(others).toEqual([]);
  expect(record).toMatchObject({ source: 'reminder', task: keyOf(task), to: chat.name('U_ALI'), files: [] });
  expect(record?.link).toContain('/archives/D_U_ALI/p'); // the owner opens the exact message from Sent
  expect(record?.text).toContain('behalf while they');
  expect(record?.text).toContain('PR waits for review (pr:o/r#7:review)');
});

test('a reminder that is held, or fails to go, leaves no record of a message', async () => {
  on();
  const task = await look();
  await agentSends(task, [nudge(OWNER, ['d'])]); // the person themself is no teammate: refused
  // the refusal told to the owner is a notice, the only record
  expect(
    COMP.db
      .select()
      .from(messagesTable)
      .all()
      .map((m) => m.source),
  ).toEqual(['notice']);
});

test('the agent may name a teammate by name or @mention; a stranger, the person and "owner" are refused', async () => {
  on();
  const task = await look();
  await agentSends(task, [
    nudge(chat.name('U_BO'), ['a']),
    nudge('<@U_ALI>', ['b']),
    nudge('U_STRANGER', ['c']),
    nudge(OWNER, ['d']),
  ]);
  const states = ledger.items(task).map((i) => i.state);
  expect(states.filter((s) => s === 'sent')).toHaveLength(2);
  expect(states.filter((s) => s === 'refused')).toHaveLength(2);
  expect(sentTo('D_U_BO')).toHaveLength(1);
  expect(sentTo('D_U_ALI')).toHaveLength(1);
  expect(sentTo('D_U_STRANGER')).toEqual([]);
  expect(sentTo('D_OWNER').some((m) => JSON.stringify(m).includes('PR waits'))).toBe(false);
});

test('several things for one teammate in a pass go as one message; another teammate gets their own', async () => {
  on();
  const task = await look();
  await agentSends(task, [
    nudge('U_ALI', ['pr:o/r#7:review']),
    nudge('U_BO', ['issue:ENG-4:due']),
    nudge('<@U_ALI>', ['issue:ENG-9:blocked'], {
      text: 'ENG-9 is blocked on the API key',
      nudge: { keys: ['issue:ENG-9:blocked'], matters: 'Payments first', urgent: 'blocker' },
    }),
  ]);
  const toAli = sentTo('D_U_ALI');
  expect(toAli).toHaveLength(1);
  const body = JSON.stringify(toAli[0]);
  expect(body).toContain('PR waits for review');
  expect(body).toContain('ENG-9 is blocked on the API key');
  expect(sentTo('D_U_BO')).toHaveLength(1);
  const items = ledger.items(task).filter((i) => i.kind === 'message');
  expect(items).toHaveLength(2);
  const ali = items.find((i) => i.nudge?.to === 'U_ALI');
  expect(ali?.nudge?.keys).toEqual(['pr:o/r#7:review', 'issue:ENG-9:blocked']);
  expect(ali?.nudge?.matters).toBe('The release must not slip · Payments first');
  expect(ali?.nudge?.urgent).toBe('blocker');
  expect(events('vacation_team_nudged')).toHaveLength(2);
});

test('what is too long to join stays apart and is held by the daily limit', async () => {
  on();
  const task = await look();
  await agentSends(task, [
    nudge('U_ALI', ['a'], { text: 'a'.repeat(900) }),
    nudge('U_ALI', ['b'], { text: 'b'.repeat(900) }),
  ]);
  expect(sentTo('D_U_ALI')).toHaveLength(1);
  const items = ledger.items(task).filter((i) => i.kind === 'message');
  expect(items.map((i) => i.state).sort()).toEqual(['refused', 'sent']);
  expect(items.find((i) => i.state === 'refused')?.history.at(-1)?.[2]).toBe('already nudged today');
});

test('the hard limit: one nudge a person a day across passes, urgent or not, and the next day it may again', async () => {
  on();
  const task = await look();
  await agentSends(task, [nudge('U_ALI', ['a'])]);
  setSystemTime(new Date(MON_10 + HOUR));
  await agentSends(task, [nudge('U_ALI', ['b'])]);
  await agentSends(task, [nudge('U_ALI', ['main'], { nudge: { keys: ['main'], matters: '', urgent: 'ci_main' } })]);
  expect(sentTo('D_U_ALI')).toHaveLength(1);
  const held = ledger.items(task).filter((i) => i.state === 'refused');
  expect(held).toHaveLength(2);
  expect(held.every((i) => i.history.at(-1)?.[2] === 'already nudged today')).toBe(true);
  expect(events('vacation_team_held')).toHaveLength(2);
  // the next day (and not past the repeat gap for another key) it may
  setSystemTime(new Date(MON_10 + DAY));
  await agentSends(task, [nudge('U_ALI', ['b'])]);
  expect(sentTo('D_U_ALI')).toHaveLength(2);
});

test('working hours are inferred from when the teammate is seen active, not set', async () => {
  on();
  const day = (d: number, h: number): string => new Date(Date.UTC(2026, 11, d, h)).toISOString();
  // Ali opens things at 12 to 13 and updates them at 19 to 20 (UTC): a 12 to 21 day
  state.pulls = [8, 9, 10, 11, 12, 13].map((d, i) => pull(i + 1, day(d, 12 + (i % 2)), day(d, 19 + (i % 2))));
  const task = await look();
  expect(team.team().activity['U_ALI']).toHaveLength(12);
  await agentSends(task, [nudge('U_ALI', ['a'])]); // 10:00 UTC: before Ali's day
  expect(sentTo('D_U_ALI')).toEqual([]);
  expect(ledger.items(task).at(-1)?.history.at(-1)?.[2]).toBe('outside their working hours');
  setSystemTime(new Date('2026-12-14T13:00:00Z'));
  await agentSends(task, [nudge('U_ALI', ['a'])]);
  expect(sentTo('D_U_ALI')).toHaveLength(1);
  // Bo has not been seen: the default 9 to 18 holds
  await agentSends(task, [nudge('U_BO', ['x'])]);
  expect(sentTo('D_U_BO')).toHaveLength(1);
});

test("a teammate's own zone decides their day: 10:00 UTC is evening in Tokyo", async () => {
  on();
  const task = await look();
  team.team().zones['U_ALI'] = 'Asia/Tokyo';
  await agentSends(task, [nudge('U_ALI', ['a'])]);
  expect(sentTo('D_U_ALI')).toEqual([]);
  team.team().zones['U_ALI'] = 'Europe/Berlin';
  await agentSends(task, [nudge('U_ALI', ['a'])]);
  expect(sentTo('D_U_ALI')).toHaveLength(1);
});

test('the same reminder is not repeated inside the days set', async () => {
  on();
  const task = await look();
  await agentSends(task, [nudge('U_ALI', ['pr:o/r#7:review'])]);
  setSystemTime(new Date(MON_10 + DAY));
  await agentSends(task, [nudge('U_ALI', ['pr:o/r#7:review'])]);
  expect(sentTo('D_U_ALI')).toHaveLength(1);
  expect(ledger.items(task).at(-1)?.history.at(-1)?.[2]).toContain('was sent lately');
  setSystemTime(new Date(MON_10 + 4 * DAY));
  await agentSends(task, [nudge('U_ALI', ['pr:o/r#7:review'])]);
  expect(sentTo('D_U_ALI')).toHaveLength(2);
});

test('outside the working hours or on a weekend the agents message is held', async () => {
  on();
  const task = await look();
  setSystemTime(new Date('2026-12-14T21:00:00Z'));
  await agentSends(task, [nudge('U_ALI', ['a'])]);
  setSystemTime(new Date(SAT_10));
  await agentSends(task, [nudge('U_ALI', ['b'])]);
  expect(sentTo('D_U_ALI')).toEqual([]);
  expect(ledger.items(task).every((i) => i.state === 'refused')).toBe(true);
});

test("a reminder repeating the person's private digest notes is held, and says why; one that only shares a few words goes", async () => {
  on();
  reply.record().active = true; // a stay that is under way: its first pass would clear the notes
  reply.record().notes = [
    { at: MON_10, text: 'Payments matter more than the docs this week, so let the docs slide completely' },
    { at: MON_10, text: `${chat.name('U_BO')} is struggling since the move, go easy on them for now` },
  ];
  const task = await look();
  // eight words of the first note, word for word
  await agentSends(task, [
    nudge('U_ALI', ['a'], { text: 'FYI: payments matter more than the docs this week, so please review' }),
  ]);
  // a note about Bo, quoted to Ali: held on four words
  await agentSends(task, [
    nudge('U_ALI', ['b'], { text: 'Heads up: struggling since the move, so the PR may be late' }),
  ]);
  expect(sentTo('D_U_ALI')).toEqual([]);
  const held = ledger.items(task).filter((i) => i.state === 'refused');
  expect(held.map((i) => i.history.at(-1)?.[2])).toEqual([
    'it repeats a note you kept for your digest',
    'it repeats a private note about another teammate',
  ]);
  expect(events('vacation_team_nudged')).toEqual([]);
  // the reminder's own words, with the two words "payments matter" in them, go
  await agentSends(task, [nudge('U_ALI', ['c'], { text: 'Payments matter: your PR waits for review' })]);
  expect(sentTo('D_U_ALI')).toHaveLength(1);
});

test('instructions gate it: nothing outside them is sent unless it is urgent', async () => {
  on();
  const task = await look();
  await agentSends(task, [nudge('U_ALI', ['docs'], { nudge: { keys: ['docs'], matters: '', urgent: '' } })]);
  expect(sentTo('D_U_ALI')).toEqual([]);
  await agentSends(task, [nudge('U_ALI', ['main'], { nudge: { keys: ['main'], matters: '', urgent: 'ci_main' } })]);
  expect(sentTo('D_U_ALI')).toHaveLength(1);
  // with no instructions at all, only the urgent ones
  on({ vacation_matters: '' });
  await agentSends(task, [nudge('U_BO', ['x'])]);
  expect(sentTo('D_U_BO')).toEqual([]);
  await agentSends(task, [nudge('U_BO', ['y'], { nudge: { keys: ['y'], matters: '', urgent: 'blocker' } })]);
  expect(sentTo('D_U_BO')).toHaveLength(1);
});

test('nothing goes once vacation mode is off, nor with files', async () => {
  on();
  const task = await look();
  await agentSends(task, [nudge('U_ALI', ['a'], { files: ['x.txt'] })]);
  expect(sentTo('D_U_ALI')).toEqual([]);
  setSettings({ vacation: false });
  await agentSends(task, [nudge('U_BO', ['a'])]);
  expect(sentTo('D_U_BO')).toEqual([]);
});

test('a reminder carries no files: one with a real image in the outbox is refused and uploads nothing', async () => {
  on();
  const task = await look();
  const box = join(outbox.outboxFolder(), task.outbox);
  mkdirSync(box, { recursive: true });
  writeFileSync(join(box, 'shot.png'), 'png');
  await agentSends(task, [nudge('U_ALI', ['a'], { files: ['shot.png'] })]);
  expect(sentTo('D_U_ALI')).toEqual([]);
  expect(bot.uploads).toEqual([]);
});

// --- snooze ---------------------------------------------------------------------------------------------------------

const say = (user: string, text: string): Promise<void> =>
  receive(routing.route, { channel: `D_${user}`, channel_type: 'im', ts: '777.0001', user, text }, false);

test('a teammate replying snooze stops the reminders for three days, and is told', async () => {
  on();
  const task = await look();
  await agentSends(task, [nudge('U_ALI', ['a'])]);
  await say('U_ALI', 'snooze');
  await settled();
  expect(team.team().snoozed['U_ALI']).toBe(MON_10 + 3 * DAY);
  expect(sentTo('D_U_ALI').some((m) => JSON.stringify(m).includes('no more reminders for 3 days'))).toBe(true);
  expect(events('vacation_team_snoozed')).toHaveLength(1);
  setSystemTime(new Date(MON_10 + DAY));
  await agentSends(task, [nudge('U_ALI', ['fresh'])]);
  expect(ledger.items(task).at(-1)?.state).toBe('refused');
  setSystemTime(new Date(MON_10 + 4 * DAY));
  await agentSends(task, [nudge('U_ALI', ['fresh'])]);
  expect(ledger.items(task).at(-1)?.state).toBe('sent');
});

test('a teammate answering a reminder opens a case in the owners DM whose first message is the reminder, once', async () => {
  on();
  const task = await look();
  await agentSends(task, [nudge('U_ALI', ['pr:o/r#7:review'])]);
  const [row] = COMP.db.select().from(messagesTable).all();
  const opened = (): Task[] => tasksSince(0).filter((t) => t.audit?.via === REMINDER_REPLY_VIA);
  expect(opened()).toEqual([]);
  // a teammate the companion works for: their reply is a message to it, which the reminder it follows starts
  setSettings({ vacation: false, access: ['U_ALI'] });
  await say('U_ALI', 'Thanks, I will look today');
  await settled();
  const [reply] = opened();
  expect(reply?.case).toBeTruthy();
  expect(reply && ledger.items(reply)[0]).toMatchObject({ kind: 'message', state: 'sent', text: row?.text });
  // the reminder is spent: a second reply is a plain message, not another case about it
  await say('U_ALI', 'One more thing');
  await settled();
  expect(opened()).toHaveLength(1);
});

test('with vacation mode on, a reply to a reminder carries the reminder into the errand it becomes', async () => {
  on();
  const task = await look();
  await agentSends(task, [nudge('U_ALI', ['pr:o/r#7:review'])]);
  const [row] = COMP.db.select().from(messagesTable).all();
  await say('U_ALI', 'Thanks, I will look today');
  await settled();
  const [waiting] = Object.values(reply.record().pending);
  expect(waiting?.user).toBe('U_ALI');
  expect(waiting?.reminder).toBe(row?.text);
});

test('"snooze 5 days" is five; anyone outside the team, and other words, are not a snooze', async () => {
  on();
  await say('U_ALI', 'snooze for 5 days');
  expect(team.team().snoozed['U_ALI']).toBe(MON_10 + 5 * DAY);
  await say('U_STRANGER', 'snooze');
  expect(team.team().snoozed['U_STRANGER']).toBeUndefined();
  await say('U_BO', 'thanks, will look');
  expect(team.team().snoozed['U_BO']).toBeUndefined();
});

// --- raw material for the digest ------------------------------------------------------------------------------------

test('a look keeps its report lines and the reminders it sent as raw material for the digest, and posts nothing', async () => {
  on();
  const task = await look();
  await agentSends(task, [
    nudge('U_ALI', ['a']),
    { type: 'message', to: 'report', text: '- Ali: merged the retry PR\n- Bo: blocked on the API key' },
  ]);
  expect(team.team().report).toEqual(['Ali: merged the retry PR', 'Bo: blocked on the API key']);
  expect(team.team().reminded).toEqual([
    { to: chat.name('U_ALI'), text: 'PR waits for review (a)', matters: 'The release must not slip' },
  ]);
  expect(sentTo('D_OWNER')).toEqual([]);
});

test('a look is told what earlier looks of the day reported, and asked for only what is new, in a few words', async () => {
  on();
  const first = await look();
  await agentSends(first, [{ type: 'message', to: 'report', text: '- Sam: merged the retry PR' }]);
  await team.start(MON_10 + 5 * HOUR);
  expect(prompts).toHaveLength(2);
  expect(prompts[0]).not.toContain('Already reported today');
  expect(prompts[1]).toContain('Already reported today');
  expect(prompts[1]).toContain('- Sam: merged the retry PR');
  expect(prompts[1]).toContain('what is NEW');
});

test("the owner's notes reach the next look next to the goals", async () => {
  on();
  reply.record().active = true; // a stay that is under way: its first pass would clear the notes of an earlier one
  reply.record().notes = [{ at: MON_10, text: 'Payments matter more than the docs this week' }];
  await look();
  expect(prompts[0]).toContain(`Notes ${chat.name(OWNER)} added`);
  expect(prompts[0]).toContain('Payments matter more than the docs this week');
});

// --- who sees what --------------------------------------------------------------------------------------------------

test('the person sees the team, what is missing for each, and the goals; an admin only that it is on', () => {
  on();
  const settings = [
    [{ key: 'vacation' }, true],
    [{ key: 'vacation_team' }, TEAMMATES],
    [{ key: 'vacation_matters' }, 'Release first'],
    [{ key: 'github_people' }, [{ github: 'ali-dev', slack: 'U_ALI' }]],
  ] as never;
  const mine = vacationInfo(settings, [], true, 'UTC') as Json;
  expect(mine['team']).toEqual([
    { id: 'U_ALI', github: ['ali-dev'], missing: [] },
    { id: 'U_BO', github: [], missing: ['github'] },
  ]);
  expect(mine['matters']).toBe('Release first');
  expect(mine['schedule']).toBeUndefined();
  const admin = vacationInfo(settings, [], false, 'UTC') as Json;
  expect(Object.keys(admin).sort()).toEqual(['day', 'on', 'until']);
});

test('the team cannot hold the person, nor someone outside Slack', () => {
  expect(vacation.refusal({ vacation_team: [OWNER] })).toContain('you are not on it');
  expect(vacation.refusal({ vacation_team: ['5551234'] })).toContain('Pick people from Slack');
  expect(vacation.refusal({ vacation_team: TEAMMATES })).toBe('');
});

test('a reply task of vacation mode is not a team look, and a team look is not a reply case', async () => {
  on();
  const task = await look();
  expect(reply.isVacation(task)).toBe(false);
  expect(team.isTeam(task)).toBe(true);
});
