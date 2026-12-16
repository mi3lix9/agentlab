// Guest mode and "continue in private" on the shared companion, over a fake chat app that has guest chats (the real
// Telegram transport is covered in .telegram/guest.test.ts): the outbox's "private" target, tasks.moveToPrivate, the
// rules the agent is given, a turn's end reaching the guest chat, and the other apps having no guest chats at all.
import { fresh, OWNER, slack } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chat, useSlack } from '#backend/src/features/channels/index.ts';
import type { ConversationKind, Transport } from '@agentlab/platform/chat';
import { briefs } from '#backend/src/features/briefs/index.ts';
import { COMP } from '#tests/backend/support/companion/env.ts';
import { outbox } from '#backend/src/features/outbox/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import {
  key,
  ledger,
  state,
  taskIn,
  tasking as tasks,
  type Json,
  type Task,
} from '#backend/src/features/tasks/index.ts';
import { agentSends, aTask, snapshot } from '#tests/backend/support/companion/helpers-tasks.ts';

const GUEST = 'guest_-100777_m5'; // a guest chat in a group
const PRIVATE = 'guest_1001_m5'; // a guest chat in someone's private chat with another person
const HUDA = '3003';

// A chat app with guest chats, standing in for Telegram: it records what the companion asks of it.
class FakeGuestApp {
  calls: [string, ...unknown[]][] = [];
  noDm = false;
  noThread = false;
  threads = 0;

  private seen(what: string, ...args: unknown[]): void {
    this.calls.push([what, ...args]);
  }

  of(what: string): unknown[][] {
    return this.calls.filter(([w]) => w === what).map(([, ...rest]) => rest);
  }

  isGuest = (c: string): boolean => c.startsWith('guest_');
  guestPrivate = (c: string): boolean => c === PRIVATE;
  guestClosed = (c: string): void => {
    this.seen('guestClosed', c);
  };
  isDm = (c: string): boolean => !c.startsWith('-') && !c.startsWith('guest_');
  contextKind = (c: string): ConversationKind => (this.isDm(c) ? 'dm' : 'group');
  name = (uid: string): string => (uid === HUDA ? 'Huda' : uid === OWNER ? 'Sam' : uid);
  nameForAgent = (uid: string): string => this.name(uid);
  channelName = (): string => 'Family';
  botIn = (): boolean => true;
  channels = (): [] => [];
  openDm = (uid: string): Promise<string> => {
    this.seen('openDm', uid);
    return this.noDm ? Promise.reject(new Error(`${this.name(uid)} hasn't started the bot yet`)) : Promise.resolve(uid);
  };
  startThread = (
    channel: string,
    title: string,
    text: string,
    opts: Json = {},
  ): Promise<[string | null, string | null]> => {
    this.seen('startThread', channel, title, text, opts['md']);
    if (this.noThread) return Promise.resolve([null, null]);
    this.threads += 1;
    return Promise.resolve([`topic${this.threads}`, `head${this.threads}`]);
  };
  upload = (channel: string, thread: string | null, paths: string[]): Promise<string | null> => {
    this.seen(
      'upload',
      channel,
      thread,
      paths.map((p) => p.split('/').at(-1)),
    );
    return Promise.resolve('up1');
  };
  post = (channel: string, thread: string | null, text: string): Promise<string | null> => {
    this.seen('post', channel, thread, text);
    return Promise.resolve('p1');
  };
  noteOnly = (channel: string, thread: string | null): Promise<string | null> => {
    this.seen('noteOnly', channel, thread);
    return Promise.resolve(`line-${this.calls.length}`);
  };
  endLine = (channel: string, ts: string, _text: string, note: string): Promise<void> => {
    this.seen('endLine', channel, ts, note);
    return Promise.resolve();
  };
  update = (): Promise<boolean> => Promise.resolve(true);
  react = (): Promise<void> => Promise.resolve();
  reactDone = (): Promise<void> => Promise.resolve();
  turnEnded = (channel: string, ts: string, md: string, outcome: string): Promise<void> => {
    this.seen('turnEnded', channel, ts, md, outcome);
    return Promise.resolve();
  };
  lastError = (): string => 'Telegram would not';
  mention = (uid: string): string => this.name(uid);
  link = (): string => '';
  permalink = (): string => '';
  via = (): string => '';
  ask = (t: string): string => t;
  readable = (t: string): string => t;
  isAdmin = (): Promise<boolean> => Promise.resolve(true);
  dmOwner = (): string => OWNER;
  watchLines = (): void => {};
  keep = (): void => {};
  renameThread = (): Promise<void> => Promise.resolve();
  readonly HISTORY = false;
  readonly APP = 'Telegram';
  readonly GONE: string[] = [];
}

let app: FakeGuestApp;

beforeEach(async () => {
  await fresh();
  useSlack(slack);
  app = new FakeGuestApp();
  chat.use('telegram', app as unknown as Transport);
});
afterEach(() => {
  chat.unuse('telegram');
  mock.restore();
});

// A task of Huda's in a guest chat (thread 5), the agent mid-turn.
function guestTask(channel = GUEST): Task {
  return aTask({
    kind: 'colleague',
    who: HUDA,
    extra: { channel, thread_ts: '5', trigger_ts: '5', line: { ch: channel, ts: 'line5', since: 0 } },
  });
}

function lastItem(task: Task): { state: string; where?: string | undefined; note?: string | undefined } {
  const it = ledger.items(task).at(-1);
  if (!it) throw new Error('no item');
  return it;
}

test('the other chat apps have no guest chats', () => {
  expect(chat.isGuest('C9')).toBe(false);
  expect(chat.guestPrivate('C9')).toBe(false);
  expect(chat.isGuest('D_OWNER')).toBe(false);
  chat.unuse('telegram');
  expect(chat.groupDirect('C9')).toBe(false);
});

test('a guest chat id belongs to Telegram', () => {
  expect(chat.appOf(GUEST)).toBe('telegram');
  expect(chat.isGuest(GUEST)).toBe(true);
  expect(chat.guestPrivate(PRIVATE)).toBe(true);
  expect(chat.guestPrivate(GUEST)).toBe(false);
});

test("a mention in someone's private chat stays between them: group direct is always on there", () => {
  expect(chat.groupDirect(PRIVATE)).toBe(true);
  expect(chat.groupDirect(GUEST)).toBe(false); // a group: only when the owner turned it on
});

test('"private" is refused when the conversation is not a guest mention', async () => {
  const task = aTask({ kind: 'colleague', who: HUDA });
  await agentSends(task, [{ type: 'message', to: 'private', text: 'x' }]);
  const it = lastItem(task);
  expect(it.state).toBe('refused');
  expect(it.note).toContain('not one');
  expect(app.calls).toEqual([]);
});

test('"private" in a guest chat moves the conversation to a new thread in the asker\'s private chat', async () => {
  const task = guestTask();
  const [tid, project] = [task.thread, task.route.project];
  await agentSends(task, [{ type: 'message', to: 'private', text: 'Here are the **details**.' }]);
  expect(app.of('openDm')).toEqual([[HUDA]]);
  // the first message is the text (plain, for a title) with its Markdown as the body
  expect(app.of('startThread')).toEqual([
    [HUDA, 'Check the queue', 'Here are the details.', 'Here are the **details**.'],
  ]);
  expect(lastItem(task)).toMatchObject({ state: 'sent', where: 'in a new private thread' });
  // the same T3 chat and turn, now in the new thread
  expect(task.channel).toBe(HUDA);
  expect(task.thread_ts).toBe('topic1');
  expect(task.trigger_ts).toBe('head1');
  expect([task.thread, task.route.project]).toEqual([tid, project]);
  expect(Object.keys(state.tasks)).toEqual([key(GUEST, '5')]); // the task keeps its key
  expect(state.tasks[key(GUEST, '5')]).toBe(task);
  expect(taskIn(HUDA, 'topic1')).toBe(task); // and is found by its new thread
  expect(app.of('guestClosed')).toEqual([[GUEST]]);
  // the old line is closed and the reply there says so; the new thread shows the task thinking
  expect(app.of('endLine')[0]?.slice(0, 2)).toEqual([GUEST, 'line5']);
  expect(app.of('turnEnded')).toEqual([[GUEST, '5', '↪️ Huda: continued in private.', 'answered']]);
  expect(task.line?.ch).toBe(HUDA);
  expect(app.of('noteOnly').at(-1)).toEqual([HUDA, 'topic1']);
});

test('the files of the message go to the new thread, not to the guest chat', async () => {
  const task = guestTask();
  const box = join(outbox.outboxFolder(), task.outbox);
  mkdirSync(box, { recursive: true });
  writeFileSync(join(box, 'report.pdf'), 'x');
  await agentSends(task, [{ type: 'message', to: 'private', text: 'The report.', files: ['report.pdf'] }]);
  expect(app.of('upload')).toEqual([[HUDA, 'topic1', ['report.pdf']]]);
  expect(lastItem(task).state).toBe('sent');
});

test('the asker has not started the bot: refused, and the conversation stays where it is', async () => {
  const task = guestTask();
  app.noDm = true;
  await agentSends(task, [{ type: 'message', to: 'private', text: 'x' }]);
  expect(lastItem(task)).toMatchObject({ state: 'refused', note: "Huda hasn't started the bot yet" });
  expect(task.channel).toBe(GUEST);
  expect(state.tasks[key(GUEST, '5')]).toBe(task);
  expect(app.of('startThread')).toEqual([]);
  expect(app.of('turnEnded')).toEqual([]);
});

test('the app refuses the new thread: failed with its reason, and the conversation stays where it is', async () => {
  const task = guestTask();
  app.noThread = true;
  await agentSends(task, [{ type: 'message', to: 'private', text: 'x' }]);
  expect(lastItem(task)).toMatchObject({ state: 'failed', note: 'Telegram would not' });
  expect(task.channel).toBe(GUEST);
  expect(state.tasks[key(GUEST, '5')]).toBe(task);
  expect(app.of('turnEnded')).toEqual([]);
});

test('the move is recorded for the owner', async () => {
  const recorded = spyOn(COMP, 'sent');
  const task = guestTask();
  await agentSends(task, [{ type: 'message', to: 'private', text: 'In private.' }]);
  const moved = recorded.mock.calls.map(([m]) => m).find((m) => m.title === 'Moved to a private thread with Huda');
  expect([moved?.source, moved?.text]).toEqual(['message', 'In private.']);
});

test("a guest conversation's agent is told it may move to a private thread", () => {
  const where = (channel: string): briefs.Conversation =>
    briefs.conversationOf(channel, '5', { thread: true, msgs: [] });
  const base = {
    ask: 'send me the details in private',
    owner: 'Sam',
    lines: ['l'],
    files: [],
    folder: 'f',
    channels: [],
    openPolls: [],
    guest: 'Huda',
  };
  const colleague = briefs.task({ ...base, conversation: where(GUEST) });
  expect(colleague).toContain('"private": when Huda asks to continue in private');
  expect(colleague).toContain('في الخاص');
  expect(colleague).toContain("new thread in Huda's private chat");
  expect(briefs.task({ ...base, conversation: where(GUEST), direct: true })).toContain('"private":');
  expect(briefs.task({ ...base, conversation: where(GUEST), guest: null })).toContain('"private":'); // the owner's own mention too
  expect(briefs.task({ ...base, conversation: where('C9') })).not.toContain('"private"');
  expect(briefs.task({ ...base, conversation: where('D1') })).not.toContain('"private"');
});

test("in someone's private chat the agent is told so, not that it is a group", () => {
  const where = (channel: string): briefs.Conversation =>
    briefs.conversationOf(channel, '5', { thread: true, msgs: [] });
  const base = {
    ask: 'hello',
    owner: 'Sam',
    lines: [],
    files: [],
    folder: 'f',
    channels: [],
    openPolls: [],
    guest: 'Huda',
    direct: true,
  };
  const inPrivate = briefs.task({ ...base, conversation: where(PRIVATE) });
  expect(inPrivate).toContain('asked this in a private chat with someone');
  expect(inPrivate).not.toContain('added you to');
  const inGroup = briefs.task({ ...base, conversation: where(GUEST) });
  expect(inGroup).toContain('asked this in a group Sam added you to');
  expect(inGroup).not.toContain('private chat with someone');
});

test("a guest turn's end reaches the guest chat with its outcome and no words of the agent's", async () => {
  const task = aTask({
    extra: { channel: GUEST, thread_ts: '5', trigger_ts: '5', line: { ch: GUEST, ts: 'line5', since: 0 } },
  });
  Object.assign(task, { quiet_since: 1, workers_said: 0 });
  await agentSends(task, [{ type: 'message', to: 'thread', text: 'It is green.' }]);
  spyOn(t3, 'snapshot').mockImplementation(snapshot('completed', 'Something else it wrote last.'));
  await tasks.tick(task);
  expect(app.of('turnEnded')).toEqual([[GUEST, '5', '', 'answered']]);
  expect(app.of('post').map(([ch]) => ch)).toEqual([GUEST]); // what it sent, and nothing anywhere else
  expect(JSON.stringify(app.calls)).not.toContain('Something else it wrote last.');
});

test('a turn ending in Slack has no guest reply to rewrite', async () => {
  const task = aTask();
  Object.assign(task, { quiet_since: 1, workers_said: 0 });
  await agentSends(task, [{ type: 'message', to: 'thread', text: 'Done.' }]);
  spyOn(t3, 'snapshot').mockImplementation(snapshot('completed', 'Done.'));
  const spy = spyOn(chat, 'turnEnded');
  await tasks.tick(task);
  expect(spy).toHaveBeenCalledWith('C9', '9.1', '', 'answered');
  expect(app.of('turnEnded')).toEqual([]);
});
