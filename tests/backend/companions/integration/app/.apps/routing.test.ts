// Explicit routing (tests_apps/test_routing.py): one companion on Slack, Telegram and WhatsApp answers only in the app a
// message came in on.
import {
  COMPANION_DIR,
  SLACK_OWNER,
  TG_OWNER,
  agent,
  agentSends,
  api,
  bot,
  freshApps,
  gowa,
  joinGroup,
  onSlack,
  onTelegram,
  onWhatsapp,
  setSettings,
  slack,
  telegramSends,
} from './harness.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MESSAGE_MAX } from '@agentlab/platform/chat/text';
import { longText } from '#tests/backend/support/companion/long-text.ts';
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { asks, publish } from '#backend/src/features/companions/index.ts';
import { conversations } from '#backend/src/features/conversations/index.ts';
import { chat } from '#backend/src/features/channels/index.ts';
import { config } from '#tests/backend/support/companion/env.ts';
import * as drafts from '#backend/src/features/posts/utils/drafts.ts';
import * as inbox from '#backend/src/features/cases/utils/inbox.ts';
import { notices } from '#backend/src/features/outbox/index.ts';
import * as requests from '#backend/src/features/cases/utils/requests.ts';
import {
  key,
  keyOf,
  ledger,
  settled,
  state,
  tasking as tasks,
  type Action,
  type Json,
  type Task,
} from '#backend/src/features/tasks/index.ts';
import { aSnapshot } from '#tests/backend/support/companion/helpers-tasks.ts';
import { GROUP as WA_GROUP, OWNER as WA_OWNER } from '@agentlab/platform/chat/whatsapp/fake';
import { group, message, user } from '@agentlab/platform/chat/telegram/fake';

const history = bot.conversations.history;

beforeEach(freshApps);
afterEach(() => {
  mock.restore();
  chat.setPaused([]);
  config.useSettings([]);
  bot.conversations.history = history;
});

function noHistory(): void {
  bot.conversations.history = () => Promise.resolve({ ok: true, messages: [] });
}

function json(v: unknown): string {
  return JSON.stringify(v);
}

function onlyTask(): Task {
  const all = Object.values(state.tasks);
  expect(all).toHaveLength(1);
  return all[0] as Task;
}

function sendMessages(): Json[] {
  return api.calls.filter(([m]) => m === 'sendMessage').map(([, p]) => p);
}

// The handler a button's action id was registered with (every app's transport has it; Slack's are listed).
function handlerOf(action: string): (a: Action) => Promise<void> | void {
  const found = slack?.actions.filter(([m]) => m === action) ?? [];
  expect(found).toHaveLength(1);
  return (found[0] as [unknown, (a: Action) => Promise<void> | void])[1];
}

test('it runs every app with the first as home', () => {
  expect(chat.KEYS).toEqual(['slack', 'telegram', 'whatsapp']);
  expect(chat.MAIN_KEY).toBe('slack');
  expect(chat.APP()).toBe('Slack');
  expect(chat.home()).toBe('slack'); // no home set on the hub
  expect([chat.appOf('C123'), chat.appOf('U_OWNER')]).toEqual(['slack', 'slack']);
  expect([chat.appOf('-100777'), chat.appOf(TG_OWNER), chat.appOf('')]).toEqual(['telegram', 'telegram', 'slack']);
  expect([chat.appOf(WA_OWNER), chat.appOf(WA_GROUP)]).toEqual(['whatsapp', 'whatsapp']);
});

test("the owner is known in each app by that app's id", () => {
  expect(Object.fromEntries(config.OWNERS)).toEqual({ slack: SLACK_OWNER, telegram: TG_OWNER, whatsapp: WA_OWNER });
  expect(config.isOwner(SLACK_OWNER) && config.isOwner(TG_OWNER) && !config.isOwner('2002')).toBe(true);
  expect([config.ownerIn('slack'), config.ownerIn('telegram')]).toEqual([SLACK_OWNER, TG_OWNER]);
  expect([chat.owner('C1'), chat.owner('-100777'), chat.owner()]).toEqual([SLACK_OWNER, TG_OWNER, SLACK_OWNER]);
  expect([chat.dmOwner('C1'), chat.dmOwner('-100777')]).toEqual(['D_OWNER', TG_OWNER]);
  expect([chat.owner(WA_GROUP), chat.dmOwner(WA_GROUP)]).toEqual([WA_OWNER, WA_OWNER]); // their self chat
  expect(chat.dmOwner()).toBe('D_OWNER'); // nothing to go by: the home app
});

test("the hub's test message goes to the owner's DM on that app", async () => {
  await asks.take('test-1', { type: 'test', app: 'telegram' });
  await settled();
  const sent = telegramSends();
  expect(sent).toHaveLength(1);
  expect(String(sent[0]?.['chat_id'])).toBe(TG_OWNER);
  expect(json(sent[0])).toContain('A test from the hub');
  expect(bot.messages).toEqual([]);
  await notices.test('signal'); // an app it doesn't run: recorded, nothing sent
  expect(telegramSends()).toHaveLength(1);
  expect(bot.messages).toEqual([]);
});

test('a paused app takes no send and says why', async () => {
  chat.setPaused(['telegram']);
  expect(await chat.post(TG_OWNER, null, 'hi')).toBeNull();
  expect(chat.lastError()).toBe('paused');
  expect(await chat.update(TG_OWNER, '5', 'hi')).toBe(false);
  expect(await chat.startThread(TG_OWNER, 't', 'hi')).toEqual([null, null]);
  const refused = await chat.upload(TG_OWNER, null, []).then(
    () => '',
    (e: unknown) => (e instanceof Error ? e.message : String(e)),
  );
  expect(refused).toMatch(/paused/);
  expect(telegramSends()).toEqual([]);
  expect(await chat.post('C1', null, 'hi')).toBeTruthy(); // Slack still works
  expect(chat.connected()).toBe(chat.connected('slack')); // a paused app doesn't count as disconnected
});

test('the home the hub sets takes what belongs to no conversation', () => {
  const home = spyOn(config, 'home').mockReturnValue('telegram');
  expect([chat.home(), chat.dmOwner(), chat.owner()]).toEqual(['telegram', TG_OWNER, TG_OWNER]);
  expect(chat.dmOwner('C1')).toBe('D_OWNER'); // a conversation still decides for itself
  home.mockReturnValue('signal'); // it doesn't run it
  expect(chat.home()).toBe('slack');
  home.mockReturnValue('telegram');
  chat.setPaused(['telegram']); // the hub refuses this; the bot never uses it
  expect(chat.home()).toBe('slack');
});

test('a task from Telegram is answered on Telegram only', async () => {
  const log = agent();
  await onTelegram(message('please summarise the open invoices'));
  expect(log.started).toHaveLength(1);
  expect(log.started[0]?.[2]).not.toContain('Slack');
  const task = onlyTask();
  expect(task.channel).toBe(TG_OWNER);
  expect(task.party).toEqual({ kind: 'owner', user: TG_OWNER });
  expect(task.audit?.by).toBe(TG_OWNER);
  expect(telegramSends().length).toBeGreaterThan(0);
  expect(bot.messages).toEqual([]);
  expect(bot.updates).toEqual([]);
});

test('a task from Slack is answered on Slack only', async () => {
  const log = agent();
  noHistory();
  await onSlack('C_TECH', '100.1', SLACK_OWNER, '<@BCOMPANION> check the queue', true);
  expect(log.started).toHaveLength(1);
  expect(log.started[0]?.[2]).not.toContain('Telegram');
  const task = onlyTask();
  expect(task.channel).toBe('C_TECH');
  expect(task.party?.user).toBe(SLACK_OWNER);
  expect(bot.messages.length).toBeGreaterThan(0);
  for (const m of bot.messages) expect(m.channel).toBe('C_TECH');
  expect(telegramSends()).toEqual([]);
});

test('a stranger is refused in their app the way that app needs', async () => {
  const log = agent();
  await onTelegram(
    message('hi', { frm: user(2002, 'Mallory'), chat: { id: 2002, type: 'private', first_name: 'Mallory' } }),
  );
  const said = sendMessages();
  expect(said).toHaveLength(1);
  expect(said[0]?.['chat_id']).toBe(2002);
  expect(String(said[0]?.['text'])).toContain('only take tasks from my owner');
  expect(bot.messages).toEqual([]);
  expect(log.started).toEqual([]);
  await onSlack('C_TECH', '100.2', 'U_ALEX', '<@BCOMPANION> do this', true);
  expect(String(bot.messages.at(-1)?.['text'])).toContain(`<@${SLACK_OWNER}>`); // Slack names the owner
  expect(sendMessages()).toHaveLength(1);
});

test('a stranger is refused once per person on Telegram and once per thread on Slack', async () => {
  agent();
  const mallory = { frm: user(2002, 'Mallory'), chat: { id: 2002, type: 'private', first_name: 'Mallory' } };
  await onTelegram(message('hi', mallory));
  await onTelegram(message('hello?', mallory));
  await joinGroup(group(-100777, 'Team'));
  await onTelegram(message('@companion_bot do this', { frm: user(2002, 'Mallory'), chat: group(-100777, 'Team') }));
  expect(sendMessages().filter((p) => String(p['text']).includes('only take tasks'))).toHaveLength(1);
  await onSlack('C_TECH', '100.2', 'U_ALEX', '<@BCOMPANION> do this', true);
  await onSlack('C_TECH', '100.3', 'U_ALEX', '<@BCOMPANION> and this', true);
  await onSlack('C_TECH', '100.4', 'U_ALEX', '<@BCOMPANION> please?', true, '100.2'); // in the first thread again
  expect(bot.messages.filter((m) => String(m['text']).includes('I only take tasks from'))).toHaveLength(2);
});

for (const [who, letThrough] of [
  [SLACK_OWNER, true],
  [TG_OWNER, true],
  ['2002', false],
] as const) {
  test(`the owner presses owner buttons from either app (${who})`, async () => {
    const pressed: [string, string][] = [];
    spyOn(inbox, 'decide').mockImplementation((k) => {
      pressed.push(['inbox', k]);
      return Promise.resolve();
    });
    spyOn(drafts, 'finish').mockImplementation((k) => {
      pressed.push(['draft', k]);
      return Promise.resolve();
    });
    for (const action of ['inbox_approve', 'draft_post'])
      await handlerOf(action)({ action, value: 'k1', user: who, channel: 'D_OWNER', ts: '1.0', thread: null });
    await settled();
    expect(pressed).toEqual(
      letThrough
        ? [
            ['inbox', 'k1'],
            ['draft', 'k1'],
          ]
        : [],
    );
  });
}

test('a Telegram group task stays in that group', async () => {
  agent();
  const team = group(-100777, 'Team');
  await joinGroup(team);
  api.calls = [];
  await onTelegram(message('@companion_bot what is on the board', { chat: team }));
  expect(onlyTask().channel).toBe('-100777');
  for (const p of telegramSends()) expect(['-100777', -100777]).toContain(p['chat_id'] as string);
  expect(bot.messages).toEqual([]);
});

test('the heartbeat lists each app and its connection', async () => {
  await joinGroup(group(-100777, 'Team'));
  await publish.now();
  const hb = JSON.parse(readFileSync(join(COMPANION_DIR, 'heartbeat.json'), 'utf8')) as Json;
  expect(hb['app']).toBe('slack');
  expect(hb['apps']).toEqual(['slack', 'telegram', 'whatsapp']);
  expect(new Set(Object.keys(hb['connections'] as Json))).toEqual(new Set(['slack', 'telegram', 'whatsapp']));
  const channels = hb['channels'] as Json[];
  expect(channels).toContainEqual({ id: '-100777', name: 'Team', member: true, app: 'telegram' }); // the hub reads app
  for (const c of channels) expect(c['app']).toBe(chat.appOf(String(c['id'])));
});

const ALEX_DM = 'D_U_ALEX';

// Set where kinds of notice go, as the hub would ({kind: dest}); every app reachable.
function noticesTo(prefs: Record<string, string>): void {
  spyOn(chat, 'reachable').mockReturnValue(true);
  spyOn(config, 'noticePrefs').mockReturnValue(prefs);
}

// Alex wrote to the companion in his Slack DM: his task, its case in the owner's Slack DM.
async function slackCase(): Promise<Task> {
  agent();
  const msg = { ts: '60.1', user: 'U_ALEX', text: 'I fixed them' };
  bot.thread(ALEX_DM, '60.1').push(msg);
  if (!slack) throw new Error('no Slack transport');
  spyOn(slack, 'threadMessages').mockResolvedValue([slack.threadMessage(msg)]);
  spyOn(tasks, 'historyWith').mockReturnValue([]);
  await tasks.start(ALEX_DM, '60.1', '60.1', 'I fixed them', null, 'U_ALEX');
  await settled();
  const t = state.tasks[key(ALEX_DM, '60.1')];
  if (!t) throw new Error('no task');
  return t;
}

// The owner presses a button: the same handler takes it whichever app the card is in.
async function press(action: string, value: string, channel: string, ts: string): Promise<void> {
  await handlerOf(action)({ action, value, user: TG_OWNER, channel, ts, thread: null });
  await settled();
}

describe('notices across apps', () => {
  test("with approvals on Telegram a Slack case's preview goes there and the case stays on Slack", async () => {
    noticesTo({ approval: 'telegram' });
    const t = await slackCase();
    await agentSends(t, [{ type: 'message', to: '#random', text: 'Release today!' }]);
    const cards = telegramSends().filter((p) => json(p).includes('Release today!'));
    expect(cards).toHaveLength(1);
    expect(String(cards[0]?.['chat_id'])).toBe(TG_OWNER);
    expect(bot.messages.filter((m) => m['text'] === 'Post this?')).toEqual([]);
    const it = ledger.items(t).find((i) => i.kind === 'message');
    expect(it?.card?.ch).toBe(TG_OWNER);
    await press('post_send', keyOf(t), TG_OWNER, it?.card?.ts ?? '');
    expect(bot.messages.some((m) => m.channel === 'C_RANDOM' && json(m).includes('Release today!'))).toBe(true);
    expect([t.case?.copy?.ch, t.case?.private.ch]).toEqual(['D_OWNER', 'D_OWNER']); // the case stays on Slack
    expect(json(bot.messages.at(-1))).toContain('Message posted'); // its record line, in the case's private thread
  });

  test('with questions on Telegram the question stays in the case and a pointer reaches Telegram', async () => {
    noticesTo({ question: 'telegram' });
    const t = await slackCase();
    api.calls = [];
    await tasks.reply(t, 'Which branch should Alex use?', null, 'asked you');
    await settled();
    const priv = bot.messages.filter((m) => m['thread_ts'] === t.case?.private.ts);
    expect(json(priv)).toContain('Which branch');
    const sent = telegramSends();
    expect(sent).toHaveLength(1);
    expect(String(sent[0]?.['chat_id'])).toBe(TG_OWNER);
    expect(json(sent[0])).toContain('asked you');
    expect(json(sent[0])).not.toContain('Which branch');
  });

  test('with defaults a notice goes where the work started', async () => {
    noticesTo({});
    const t = await slackCase();
    api.calls = [];
    await tasks.reply(t, 'Which branch should Alex use?', null, 'asked you');
    await settled();
    expect(telegramSends()).toEqual([]);
  });

  test('a review batch a colleague asked for follows review', async () => {
    noticesTo({ review: 'telegram' });
    expect(await notices.place('review', null, 'C_TECH')).toMatchObject({ channel: TG_OWNER, thread: null });
    spyOn(config, 'noticePrefs').mockReturnValue({});
    expect(await notices.place('review', null, 'C_TECH')).toMatchObject({ channel: 'D_OWNER', thread: null });
  });

  test("a rule beats the kind's preference, and a rule the policy refuses is left out", async () => {
    noticesTo({ approval: 'telegram' });
    const t = await slackCase();
    const rules = [
      { id: 'a', position: 0, match: { came_in_on: 'signal' }, action: { do: 'approval' } }, // refused
      { id: 'b', position: 1, match: { by: 'person' }, action: { do: 'notify', to: 'home' } },
    ];
    spyOn(config, 'rules').mockReturnValue(rules);
    expect(await notices.place('approval', t)).toEqual(await conversations.aim(t, 'owner')); // home is Slack: where it started
    expect(notices.rules().map((r) => r.id)).toEqual(['b']);
  });

  test("an approval rule makes even a post in the task's own channel wait", async () => {
    agent();
    noticesTo({});
    spyOn(config, 'rules').mockReturnValue([
      { id: 'a', position: 0, match: { words: ['release'] }, action: { do: 'approval' } },
    ]);
    noHistory();
    await onSlack('C_TECH', '300.1', SLACK_OWNER, '<@BCOMPANION> announce the release', true);
    const task = onlyTask();
    expect(task.preview).toBe(true);
    await agentSends(task, [{ type: 'message', to: '#ask-tech', text: 'Release today!' }]);
    expect(bot.messages.filter((m) => m['text'] === 'Post this?').length).toBeGreaterThan(0);
  });

  test("a post rule offers the turn's result to its channel for the owner's preview", async () => {
    agent();
    noticesTo({});
    spyOn(config, 'rules').mockReturnValue([
      { id: 'a', position: 0, match: { words: ['release'] }, action: { do: 'post', channel: 'C_RANDOM' } },
    ]);
    noHistory();
    await onSlack('C_TECH', '500.1', SLACK_OWNER, '<@BCOMPANION> ship the release notes', true);
    const task = onlyTask();
    await tasks.reply(task, 'The release notes are out.', null, 'asked you'); // a question: nothing to post
    expect(bot.messages.filter((m) => m['text'] === 'Post this?')).toEqual([]);
    await agentSends(task, [{ type: 'message', to: 'thread', text: 'The release notes are out.' }]);
    await tasks.finishTurn(task, aSnapshot('completed', 'Sent.')); // what it sent to the thread is what the rule offers on
    await settled();
    const cards = bot.messages.filter((m) => m['text'] === 'Post this?');
    expect(cards).toHaveLength(1);
    expect(json(cards[0])).toContain('The release notes are out.');
    expect(cards[0]?.channel).toBe('D_OWNER'); // the owner's DM, never the channel thread others read
    expect(bot.messages.filter((m) => m.channel === 'C_RANDOM')).toEqual([]); // it waits for the owner
    expect(ledger.items(task).at(-1)?.state).toBe('awaiting_owner');
  });

  test('a post rule offers the whole of a long reply, not a clipped part of it', async () => {
    agent();
    noticesTo({});
    spyOn(config, 'rules').mockReturnValue([
      { id: 'a', position: 0, match: { words: ['release'] }, action: { do: 'post', channel: 'C_RANDOM' } },
    ]);
    noHistory();
    await onSlack('C_TECH', '502.1', SLACK_OWNER, '<@BCOMPANION> ship the release notes', true);
    const task = onlyTask();
    const text = longText(MESSAGE_MAX);
    await agentSends(task, [{ type: 'message', to: 'thread', text }]);
    await tasks.finishTurn(task, aSnapshot('completed', 'Sent.'));
    await settled();
    const sent = ledger.items(task).find((i) => i.to === 'thread');
    const offered = ledger.items(task).findLast((i) => i.to === 'channel');
    expect(offered?.text).toBe(sent?.text);
    expect(offered?.text?.length ?? 0).toBeGreaterThan(11_000);
  });

  test('a post rule never offers a private word to the owner on to its channel', async () => {
    agent();
    noticesTo({});
    spyOn(config, 'rules').mockReturnValue([
      { id: 'a', position: 0, match: { words: ['release'] }, action: { do: 'post', channel: 'C_RANDOM' } },
    ]);
    noHistory();
    await onSlack('C_TECH', '501.1', SLACK_OWNER, '<@BCOMPANION> ship the release notes', true);
    const task = onlyTask();
    await agentSends(task, [{ type: 'message', to: 'owner', text: 'The private brief says wait.' }]);
    await tasks.finishTurn(task, aSnapshot('completed', 'Sent.'));
    await settled();
    expect(bot.messages.filter((m) => m['text'] === 'Post this?')).toEqual([]);
  });

  test('an inbox ask card on Telegram still relays the owner reply', async () => {
    noticesTo({ approval: 'telegram' });
    setSettings({ requests_channel: 'C_REQ' });
    await onSlack('C_REQ', '90.1', 'U_ALEX', '<@BCOMPANION> bigger logo', true);
    const [a] = Object.values(inbox.asks());
    expect(a?.dm).toBe(TG_OWNER);
    expect(bot.messages.filter((m) => m.channel === 'D_OWNER')).toEqual([]);
    await onTelegram(message('not this week', { message_thread_id: Number(a?.card) }));
    const told = bot.messages.at(-1);
    expect([told?.channel, told?.['thread_ts']]).toEqual(['C_REQ', '90.1']);
    expect(json(told)).toContain('not this week');
  });
});

test("each channel offers the features its app can do, and the owner's choice gates them", async () => {
  expect(chat.features('slack').map((f) => f.key)).toEqual(['errands', 'auto_settle', 'route_by_name']); // Slack with the owner's token
  expect(chat.features('telegram').map((f) => f.key)).toEqual([
    'topics',
    'group_topics',
    'native',
    'group_direct',
    'team_groups',
    'group_access',
    'guest_files_chat',
    'auto_settle',
    'route_by_name',
  ]);
  expect(chat.features('whatsapp').map((f) => f.key)).toEqual(['auto_settle', 'route_by_name', 'trigger']);
  const noticed: Json[] = [];
  spyOn(requests, 'notice').mockImplementation((ev) => {
    noticed.push(ev);
    return Promise.resolve();
  });
  await onSlack('C_TECH', '400.1', 'U_ALEX', '<@U_OWNER> can you look at this?');
  expect(noticed).toHaveLength(1); // errands on: the default
  // the owner turned it off, as the channels service tells the Slack attachment
  config.useSettings([
    {
      channel: 'leafy-slack',
      companion: 'leafy',
      app: 'slack',
      home: true,
      paused: false,
      features: { errands: false },
    },
  ]);
  await onSlack('C_TECH', '400.2', 'U_ALEX', '<@U_OWNER> and this?');
  expect(noticed).toHaveLength(1);
  expect(config.feature('telegram', 'topics')).toBe(true);
  expect(config.feature('telegram', 'group_topics')).toBe(false); // the owner's to turn on
});

test('work from the hub for a Telegram group reaches the owner on Telegram', async () => {
  agent();
  await joinGroup(group(-100777, 'Team'));
  await asks.take('a1', { type: 'task', text: 'Announce the release', channel: '-100777', review: false });
  await settled();
  const task = onlyTask();
  expect(task.channel).toBe(TG_OWNER);
  expect(task.audit?.by).toBe(TG_OWNER);
  expect(bot.messages).toEqual([]);
  await asks.take('a2', { type: 'task', text: 'Announce it here too', channel: 'C_TECH', review: false });
  await settled();
  expect(new Set(Object.values(state.tasks).map((t) => t.channel))).toEqual(new Set([TG_OWNER, 'D_OWNER']));
});

test('a WhatsApp call is answered on WhatsApp only, and the others never send there', async () => {
  const log = agent();
  await onWhatsapp('/leafy what is on the board', { chat: WA_GROUP });
  const task = onlyTask();
  expect(task.channel).toBe(WA_GROUP);
  expect(task.party).toEqual({ kind: 'owner', user: WA_OWNER });
  for (const [, b] of gowa.sends()) expect(b['phone']).toBe(WA_GROUP);
  expect(bot.messages).toEqual([]);
  expect(telegramSends()).toEqual([]);
  gowa.calls = [];
  await onTelegram(message('please summarise the open invoices'));
  noHistory();
  await onSlack('C_TECH', '700.1', SLACK_OWNER, '<@BCOMPANION> check the queue', true);
  expect(log.started).toHaveLength(3);
  expect(gowa.sends()).toEqual([]);
});

test("work from the hub reaches WhatsApp's self chat when it is home", async () => {
  agent();
  spyOn(config, 'home').mockReturnValue('whatsapp');
  await asks.take('a1', { type: 'task', text: 'Announce the release', channel: '', review: false });
  await settled();
  const task = onlyTask();
  expect(task.channel).toBe(WA_OWNER);
  expect(bot.messages).toEqual([]);
  expect(telegramSends()).toEqual([]);
  expect(new Set(gowa.sends().map(([, b]) => b['phone']))).toEqual(new Set([WA_OWNER]));
});
