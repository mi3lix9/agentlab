// People the owner gave access on WhatsApp (tests_whatsapp/test_access.py): in their 1:1 chat with the owner, their
// messages that start with the trigger word call it as their request; nowhere else, nobody else. The owner gives and
// takes access with "/leafy /allow" and "/leafy /deny" in that chat, confirmed there and in the self chat.
import {
  STATUS,
  agent,
  agentSends,
  finish,
  freshWa,
  gowa,
  hear,
  inTheirChat,
  messages,
  onlyTask,
  say,
  setSettings,
  snapshot,
  wa,
} from './harness.ts';
import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { stamp } from '@agentlab/t3/db';
import * as fmt from '@agentlab/platform/chat/whatsapp/format';
import { CALL_WINDOW_MS, COMMAND_REPLY_MS } from '@agentlab/platform/chat/whatsapp/transport';
import { DAY_MS, HOUR_MS, MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { config } from '#tests/backend/support/companion/env.ts';
import * as mirror from '#backend/src/features/cases/utils/mirror.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { cases } from '#backend/src/features/cases/index.ts';
import { outbox } from '#backend/src/features/outbox/index.ts';
import { decisions, machine, settled, state, tasking as tasks, type Json } from '#backend/src/features/tasks/index.ts';
import { FRIEND, GROUP, OWNER, payload } from '@agentlab/platform/chat/whatsapp/fake';

const STRANGER = '491700000003@s.whatsapp.net';

beforeEach(freshWa);

function now(): number {
  return Date.now();
}

// A message the person of `chat` wrote.
async function theirs(text: string, opts: { chat?: string; sender?: string } & Json = {}): Promise<Json> {
  const { chat = FRIEND, sender = FRIEND, ...extra } = opts;
  const p = payload(text, { chat, fromMe: false, sender, ...extra });
  await hear(p);
  return p;
}

function allowed(): void {
  setSettings({ access: [FRIEND] });
}

test("their trigger in their chat is their request, the owner sees it, and it's answered there", async () => {
  allowed();
  const log = agent();
  const p = await theirs('/leafy when is the invoice due?');
  const [[, , prompt]] = log.started as [[string, string, string]];
  expect(prompt).toContain('when is the invoice due?');
  const [, task] = onlyTask();
  expect(machine.party(task)).toEqual({ kind: 'colleague', user: FRIEND });
  expect(task.audit?.by).toBe(FRIEND);
  expect(wa.name(FRIEND)).toBe('Alex');
  // as a colleague's on Slack: the owner follows it in their self chat, a copy of the talk and a private thread
  expect(task.case?.copy?.ch).toBe(OWNER);
  expect(task.case?.private.ch).toBe(OWNER);
  expect(inTheirChat(FRIEND)).toEqual([
    ['react', '👀'],
    ['send', 'Thinking…'],
  ]); // it read it, and works on it
  const status = gowa.sends(FRIEND).find(([path]) => path === '/send/message');
  expect(status?.[1]['reply_message_id']).toBe(p['id']); // the status line is a reply to their message
  gowa.calls = [];
  await finish(task, 'On the 15th.', 'owner'); // told the owner only: Alex still waits for an answer, so it is asked first
  expect(machine.running(task)).toBe(true);
  expect(inTheirChat(FRIEND)).toEqual([]); // nothing of it shows
  await agentSends(task, [{ type: 'message', to: 'colleague', text: 'It is due on the 15th.' }]);
  // the answer takes over the status message of the call, which already quotes it
  const answer = gowa.sends(FRIEND).find(([, b]) => String(b['message']).includes('the 15th'));
  expect(answer?.[0]).toMatch(/^\/message\/.+\/update$/); // an edit of that status message, not a new message
  expect(String(answer?.[1]['message']).startsWith(fmt.signature('Leafy'))).toBe(true);
  expect(inTheirChat(FRIEND)).toEqual([['edit', 'It is due on the 15th.']]);
  expect(new Set(gowa.sends().map(([, b]) => b['phone']))).toEqual(new Set([OWNER, FRIEND]));
});

test('their call the owner took over in T3 just says done: nothing of the owner’s side shows', async () => {
  allowed();
  agent();
  await theirs('/leafy when is the invoice due?');
  const [, task] = onlyTask();
  gowa.calls = [];
  const running = { running: true, last_status: '', last_done: '', typed: 'Check with finance first' };
  spyOn(t3, 'snapshot').mockImplementation(snapshot(null, null, running));
  await tasks.tick(task);
  await settled();
  expect(machine.inT3(task)).toBe(true);
  expect(inTheirChat(FRIEND)).toEqual([['edit', 'Done.']]);
});

test('nothing else of theirs is a call', async () => {
  allowed();
  const log = agent();
  await theirs('/leafy summarise the group', { chat: GROUP }); // in a group, even with access
  await theirs('leafy, are you there?'); // no trigger
  await theirs('/leafy hi', { sender: STRANGER }); // in their chat, but someone else wrote it
  expect(log.started).toEqual([]);
  expect(gowa.sends()).toEqual([]);
  expect(wa.logs.size).toBe(0);
  expect(wa.meta.guests).toEqual({});
});

test('only their reply to its message follows up without the trigger', async () => {
  allowed();
  const log = agent();
  await theirs('/leafy when is the invoice due?');
  const [, task] = onlyTask();
  const sent = (wa.logs.get(FRIEND) ?? []).find((e) => e.me)?.id ?? ''; // its 'Thinking…'
  await theirs('and the one from March?'); // plain: nothing, even while their task runs
  await theirs('the March one', { replied_to_id: 'SOMEONE_ELSES' }); // a reply, but not to it
  expect(log.sent).toEqual([]);
  expect(log.started.length).toBe(1);
  await theirs('and the one from March?', { replied_to_id: sent });
  expect(log.started.length).toBe(1);
  expect(log.sent.at(-1)?.[1]).toContain('and the one from March?');
  expect(Object.keys(state.tasks).length).toBe(1);
  expect(machine.running(task)).toBe(true);
});

test('without access their trigger is dropped unanswered', async () => {
  const log = agent();
  await theirs('/leafy do my homework');
  await theirs('/leafy hi', { chat: STRANGER, sender: STRANGER });
  expect(log.started).toEqual([]);
  expect(gowa.calls).toEqual([]);
  expect(wa.logs.size).toBe(0);
  expect(state.tasks).toEqual({});
});

test('their chat closes after the window, and at once when access goes', async () => {
  allowed();
  agent();
  await theirs('/leafy hello');
  expect(wa.maySend(FRIEND)).toBe('');
  expect(wa.maySend(STRANGER)).toBeTruthy(); // never a new chat
  expect(wa.maySend(GROUP)).toBeTruthy(); // never a group
  const guest = wa.meta.guests[FRIEND];
  if (guest) guest.at -= CALL_WINDOW_MS + SECOND_MS;
  gowa.calls = [];
  expect(await wa.post(FRIEND, null, 'late')).toBeNull();
  expect(gowa.sends()).toEqual([]);
  await theirs('/leafy again'); // their call renews it
  expect(wa.maySend(FRIEND)).toBe('');
  setSettings({}); // the hub took their access away
  expect(await wa.post(FRIEND, null, 'still there?')).toBeNull();
  expect(wa.lastError()).toContain('writes only in a chat you called it from');
});

test('the owner allows and denies in their chat and hears back there and in the self chat', async () => {
  const log = agent();
  gowa.history[FRIEND] = [{ id: 'X1', is_from_me: false, sender_display_name: 'Alex K', timestamp: 't' }];
  const allow = await say('/leafy /allow', { chat: FRIEND });
  expect(config.accessList()).toEqual([FRIEND]);
  expect(log.started).toEqual([]);
  expect(wa.meta.calls).toEqual({});
  // answered where the owner said it: ✅ on the command and one line, then logged in the self chat
  expect(inTheirChat(FRIEND)).toEqual([
    ['react', '✅'],
    ['send', 'Alex K can now call me here: start a message with /leafy.'],
  ]);
  expect(gowa.sends(FRIEND)[0]?.[0]).toBe(`/message/${String(allow['id'])}/reaction`); // on the command itself
  let told = messages(OWNER);
  expect(told.length).toBe(1);
  expect(String(told[0]?.['message'])).toContain('Alex K (+491700000002)');
  expect(String(told[0]?.['message'])).toContain('can call me now');
  gowa.calls = [];
  await say('/leafy /allow', { chat: FRIEND });
  expect(inTheirChat(FRIEND)[1]).toEqual([
    'send',
    'Alex K could already call me here: a message that starts with /leafy.',
  ]);
  await theirs('/leafy hi');
  expect(log.started.length).toBe(1);
  expect(wa.maySend(FRIEND)).toBe('');
  gowa.calls = [];
  await say('/leafy /deny', { chat: FRIEND });
  expect(config.accessList()).toEqual([]);
  expect(inTheirChat(FRIEND)).toEqual([
    ['react', '✅'],
    ['send', "Access removed: I won't answer /leafy here any more."],
  ]);
  told = messages(OWNER);
  expect(told.length).toBe(1);
  expect(String(told[0]?.['message'])).toContain('can no longer call me');
  gowa.calls = [];
  await say('/Leafy /REMOVE', { chat: FRIEND });
  expect(inTheirChat(FRIEND)[1]).toEqual(['send', 'There was no access to remove.']);
  expect(String(messages(OWNER).at(-1)?.['message'])).toContain('had no access');
  wa.meta.commands[FRIEND] = (wa.meta.commands[FRIEND] ?? 0) - COMMAND_REPLY_MS - SECOND_MS; // its answer's moment passed
  expect(wa.maySend(FRIEND)).toBeTruthy();
  await theirs('/leafy hi again');
  expect(log.started.length).toBe(1);
});

test("the owner's commands do nothing in a group and point to the chat from the self chat", async () => {
  const log = agent();
  await say('/leafy /allow', { chat: GROUP });
  expect(config.accessList()).toEqual([]);
  expect(gowa.sends()).toEqual([]);
  expect(log.started).toEqual([]);
  await say('/leafy /allow');
  expect(config.accessList()).toEqual([]);
  expect(log.started).toEqual([]);
  const all = messages();
  expect(all.length).toBe(1);
  expect(all[0]?.['phone']).toBe(OWNER);
  expect(String(all[0]?.['message'])).toContain('in your chat with the person');
});

test('only the owner gives access', async () => {
  agent();
  await theirs('/leafy /allow');
  expect(config.accessList()).toEqual([]);
  expect(gowa.calls).toEqual([]);
});

test('the case says it is their WhatsApp chat with the owner', async () => {
  allowed();
  agent();
  await theirs('/leafy hi');
  const [, task] = onlyTask();
  expect(task.audit?.via).toBe('in your WhatsApp chat with Alex (+491700000002)');
  expect(messages(OWNER).some((m) => String(m['message']).includes('in your WhatsApp chat with Alex'))).toBe(true);
  expect(wa.via(OWNER)).toBe(''); // the self chat and groups read as any app's
  expect(wa.via(GROUP)).toBe('');
});

test('they are named as the owner saved them', async () => {
  allowed();
  agent();
  await theirs('/leafy hi', { sender_display_name: 'Yosef Ahmed' }); // GOWA's: the owner's contact name, else theirs
  expect(wa.name(FRIEND)).toBe('Yosef Ahmed');
  expect(wa.via(FRIEND)).toBe('in your WhatsApp chat with Yosef Ahmed (+491700000002)');
});

test('their status says only how long while it works, and the case ticks and mirrors', async () => {
  allowed();
  agent();
  await theirs('/leafy sort my invoices');
  const [, task] = onlyTask();
  const status = (wa.logs.get(FRIEND) ?? []).find((e) => e.call === 'working');
  if (!status) throw new Error('no status message');
  const step = 'Reading invoices.pdf; waiting for Sam to approve';
  for (const minutes of [2, 5, 9, 20]) {
    // WhatsApp lets it edit for about 15 minutes: then it stops
    status.shown = now() - minutes * MINUTE_MS;
    status.at = status.shown;
    Object.assign(task, { last_status: '', last_status_at: 0 });
    if (task.line) task.line = { ...task.line, since: status.at };
    const running = snapshot('running', null, { running: true, last_done: '', messages: [['m1', stamp(), step]] });
    spyOn(t3, 'snapshot').mockImplementation(running);
    await tasks.tick(task);
    await mirror.sync(task);
    await settled();
  }
  await tasks.tick(task); // throttled: no edit within STATUS_GAP of the last
  await finish(task, 'Sorted.', 'owner');
  await agentSends(task, [{ type: 'message', to: 'colleague', text: 'Sorted them by month.' }]);
  await mirror.sync(task);
  await settled();
  const seen = inTheirChat(FRIEND);
  expect(seen.slice(0, 2)).toEqual([
    ['react', '👀'],
    ['send', 'Thinking…'],
  ]);
  expect(seen.filter(([k]) => k === 'edit').map(([, w]) => w)).toEqual([
    'Working on it…',
    'Still working… (5 min)',
    'Still working… (9 min)',
  ]);
  expect(seen.at(-1)).toEqual(['send', 'Sorted them by month.']);
  expect(seen.slice(1, -1).filter(([, w]) => !STATUS.test(w))).toEqual([]);
  expect(seen.length).toBe(6);
  for (const [, b] of gowa.sends(FRIEND)) {
    expect(JSON.stringify(b)).not.toContain('invoices.pdf');
    expect(JSON.stringify(b)).not.toContain('Sam');
  }
  const copies = Object.values(task.mirror?.copies ?? {});
  expect(copies.length).toBeGreaterThan(0);
  for (const c of copies) expect(['copied', 'edited']).toContain(c.state);
});

test('the status becomes the answer when it comes before the turn ends', async () => {
  allowed();
  agent();
  await theirs('/leafy quick one');
  const [, task] = onlyTask();
  await agentSends(task, [{ type: 'message', to: 'colleague', text: 'Here you go.' }]);
  const once: [string, string][] = [
    ['send', 'Thinking…'],
    ['edit', 'Here you go.'],
  ];
  expect(inTheirChat(FRIEND).slice(1)).toEqual(once); // one message, not two
  await finish(task, 'Sent it.', 'owner');
  expect(inTheirChat(FRIEND).slice(1)).toEqual(once); // never "Done." over it
});

// A message in GOWA's store, `ago` ms old.
function stored(text: string, ago: number, mid: string, sender = FRIEND, fromMe = false): Json {
  return {
    id: mid,
    timestamp: new Date(now() - ago).toISOString().replace(/\.\d+Z$/, 'Z'),
    is_from_me: fromMe,
    content: text,
    sender_jid: sender,
    sender_display_name: fromMe ? 'Sam' : 'Alex',
  };
}

// The companion stops and starts again: what it kept is all it knows, then it replays what it missed.
async function restart(): Promise<void> {
  wa.dirty.add('meta');
  wa.flush(true);
  wa.reset();
  wa.loaded = false;
  wa.load();
  await wa.refresh();
  await wa.catchUp();
  await settled();
}

describe('after it was down an hour', () => {
  beforeEach(() => {
    wa.meta.heard = now() - HOUR_MS; // it last heard a message an hour ago, then was down
  });

  test('a call made while it was down is handled once, in order, after restarts', async () => {
    allowed();
    const log = agent();
    gowa.history[FRIEND] = [
      stored('/leafy second', 10 * MINUTE_MS, 'W2'),
      stored('/leafy before it went down', 2 * HOUR_MS, 'W0'), // heard then, or dropped then: never again
      stored('just chatting', 50 * MINUTE_MS, 'W9'), // no trigger: never a call
      stored('/leafy first', 20 * MINUTE_MS, 'W1'),
      stored('/leafy a note', 1100 * SECOND_MS, 'W8', wa.meta.owner, true), // the owner's, with the trigger
    ];
    const handed: string[] = [];
    wa.onMessage((m) => void handed.push(m.text));
    await restart();
    expect(handed).toEqual(['first', 'a note', 'second']); // in order (routing starts each with later())
    expect(log.started.map(([, t]) => t).sort()).toEqual(['a note', 'first', 'second']);
    await restart();
    expect(log.started.length).toBe(3);
    wa.handlers.pop();
    // their chat's window counts from their call's time, not from the replay
    expect(Math.abs((wa.meta.guests[FRIEND]?.at ?? 0) - (now() - 10 * MINUTE_MS))).toBeLessThan(5 * SECOND_MS);
    // in their chat, until the agent answers: 👀 and a status message for each of their calls, 👀 for the owner's
    // (its status waits STATUS_DELAY for an answer); the three start side by side, so their order mixes
    const seen = inTheirChat(FRIEND).map(([k, w]) => `${k} ${w}`);
    expect(seen.sort()).toEqual(['react 👀', 'react 👀', 'react 👀', 'send Thinking…', 'send Thinking…']);
  });

  test("replay drops a call from someone removed meanwhile, and other people's chats", async () => {
    const log = agent();
    setSettings({ access: [FRIEND] });
    gowa.history[FRIEND] = [stored('/leafy are you there?', 10 * MINUTE_MS, 'W1')];
    gowa.history[STRANGER] = [stored('/leafy hi', 10 * MINUTE_MS, 'W2', STRANGER)];
    gowa.history[GROUP] = [stored('/leafy summarise', 10 * MINUTE_MS, 'W3')];
    setSettings({}); // the owner took their access away while it was down
    await restart();
    expect(log.started).toEqual([]);
    expect(wa.meta.guests).toEqual({});
    const asked = new Set(gowa.calls.filter((c) => c.path.startsWith('/chat/')).map((c) => c.path));
    expect(asked).toEqual(new Set([`/chat/${OWNER}/messages`])); // only the self chat and allowed people's
  });

  test('replay ignores a group and what is older than a day', async () => {
    allowed();
    const log = agent();
    wa.meta.heard = now() - 3 * DAY_MS; // down for three days
    wa.meta.calls[GROUP] = now() - HOUR_MS; // the owner called it in the group before
    gowa.history[GROUP] = [stored('/leafy summarise', 10 * MINUTE_MS, 'G1', FRIEND)];
    gowa.history[FRIEND] = [
      stored('/leafy old', CALL_WINDOW_MS + MINUTE_MS, 'W1'),
      stored('/leafy new', MINUTE_MS, 'W2'),
    ];
    await restart();
    expect(log.started.map(([, t]) => t)).toEqual(['new']);
  });

  test('an answer after their window closed goes to the owner with a note', async () => {
    allowed();
    agent();
    wa.meta.heard = now() - 2 * DAY_MS; // down for two days
    gowa.history[FRIEND] = [stored('/leafy when is it due?', CALL_WINDOW_MS - MINUTE_MS, 'W1')];
    await restart();
    const [, task] = onlyTask();
    await finish(task, 'On the 15th.', 'owner');
    const guest = wa.meta.guests[FRIEND];
    if (guest) guest.at -= 2 * MINUTE_MS; // the agent took longer than the minute left
    gowa.calls = [];
    await agentSends(task, [{ type: 'message', to: 'colleague', text: 'It is due on the 15th.' }]);
    expect(messages(FRIEND)).toEqual([]);
    const moved = messages(OWNER).filter((m) => String(m['message']).includes('the 15th'));
    expect(moved.length).toBe(1);
    expect(String(moved[0]?.['message'])).toContain('Not sent to Alex');
    expect(String(moved[0]?.['message'])).toContain('writes only in a chat you called it from');
  });
});

test('a colleague with no saved name is never a number in what the agent is told, in any brief about them', async () => {
  setSettings({ access: [STRANGER] });
  const log = agent();
  wa.meta.names[OWNER] = 'Sam';
  await theirs('/leafy when is the invoice due?', { chat: STRANGER, sender: STRANGER, from_name: '' });
  const [, task] = onlyTask();
  expect(cases.who(task)).toContain('+491700000003'); // the owner's own cards name them as the app does
  expect(cases.whoForAgent(task)).toBe('a contact with no saved name');
  expect(outbox.resolve(task, 'a contact with no saved name')[0]).toBe('colleague'); // the name it was told works as "to"
  await finish(task, 'On the 15th.', 'owner');
  await agentSends(task, [{ type: 'approval', action: 'Pay the invoice', details: 'to the supplier' }]);
  await cases.ask(task, 'ask for the invoice number too', null, '1.1'); // the owner writes in the case's private thread
  await tasks.followUp(task, 'and the date', null, '1.2', 'thread', null); // a follow-up of the owner there
  const [row] = decisions.waiting();
  if (!row) throw new Error('no decision waits for the owner');
  expect(await decisions.change(row.id, 'make it shorter')).toBe('');
  await settled();
  const told = [...log.started.map(([, , m]) => m), ...log.sent.map(([, m]) => m)].join('\n');
  expect(told).toContain('a contact with no saved name');
  expect(told).not.toMatch(/\+?4917000000/); // no phone number, nor the outbox folder made of one
});

test('the hub lists them by name and number', async () => {
  allowed();
  agent();
  expect(wa.colleagues()).toEqual([{ id: FRIEND, name: '+491700000002', avatar: '' }]);
  await theirs('/leafy hi');
  expect(wa.colleagues()[0]?.name).toBe('Alex (+491700000002)');
});
