// Cases and the mirror on Discord: a colleague given access writes to the bot (privately or in a server channel); the
// owner follows it in two reply chains of their own DM (the copy and a private one), and the copy keeps in line with
// the thread: edits follow, deletions are noticed (Discord reports them).
import {
  OWNER,
  SERVER,
  agent,
  agentSends,
  api,
  body,
  dmOf,
  feed,
  fresh,
  got,
  ownerDm,
  say,
  sent,
  setSettings,
} from './harness.ts';
import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { chat } from '#backend/src/features/channels/index.ts';
import { NAME } from '#tests/backend/support/companion/env.ts';
import * as mirror from '#backend/src/features/cases/utils/mirror.ts';
import { ledger, machine, state, type Task } from '#backend/src/features/tasks/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { BOT_ID, FRIEND, apiError } from '@agentlab/platform/chat/discord/fake';

const BOT = `<@${BOT_ID}>`;
const ALEX = `discord:${FRIEND.id}`;
const raw = (id: string): string => id.replace(/^discord:/, '');

let t3log: ReturnType<typeof agent>;

beforeEach(async () => {
  await fresh();
  t3log = agent();
  setSettings({ mode: 'tag', access: [ALEX] });
  spyOn(t3, 'triage').mockResolvedValue({ ok: true, text: 'It is checking.', error: '' });
});
afterEach(() => {
  setSystemTime();
  mock.restore();
});

// An edit is copied once it has held for mirror.EDIT_SETTLE_MS: let that time pass and sync.
async function settled(task: Task): Promise<void> {
  setSystemTime(new Date(Date.now() + mirror.EDIT_SETTLE_MS + SECOND_MS));
  await mirror.sync(task);
}

function onlyTask(): Task {
  const all = Object.values(state.tasks);
  expect(all).toHaveLength(1);
  return got(all[0], 'task');
}

// What the bot wrote into the owner's DM, as one chain's messages: the replies to a head message.
function inChain(head: string): string[] {
  return sent(raw(ownerDm()))
    .filter(([, b]) => (b['message_reference'] as { message_id: string } | undefined)?.message_id === head)
    .map(([, b]) => body(b));
}

// What the copy chain shows of the thread: the bodies the mirror sent there (the case's head left out).
function copies(task: Task): string[] {
  const c = task.case?.copy;
  if (!c) throw new Error('no copy chain');
  return inChain(c.ts).filter((b) => b.includes('  ·  '));
}

function copyState(task: Task, mid: string): string | undefined {
  return task.mirror?.copies[mid]?.state;
}

test("a colleague writing privately opens a case of two chains in the owner's DM", async () => {
  const mid = await say('Hi, how many trees offset 1 MW?', { channel: dmOf(FRIEND), by: FRIEND });
  const task = onlyTask();
  expect(machine.party(task)).toEqual({ kind: 'colleague', user: ALEX });
  expect([task.thread_ts, task.channel]).toEqual([mid, dmOf(FRIEND)]);
  // the owner's DM gets the case's two chains: the copy and the private one, each rooted at its head message
  const c = task.case;
  expect([c?.copy?.ch, c?.private.ch]).toEqual([OWNER === ownerDm() ? OWNER : ownerDm(), ownerDm()]);
  const heads = sent(raw(ownerDm())).map(([, b]) => body(b));
  expect(heads.some((h) => h.includes('📋') && h.includes('Alex'))).toBe(true);
  expect(heads.some((h) => h.includes('🔒') && h.includes('Alex'))).toBe(true);
  expect(machine.split(task)).toBe(true);
  expect(t3log.started[0]?.[2]).toContain('trees offset');
  // the copy: the colleague's message as it was, who wrote it and where
  const lines = copies(task).filter((b) => b.includes('trees offset'));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toStartWith(
    `**Alex**  ·  [DM with ${NAME}](https://discord.com/channels/@me/${raw(dmOf(FRIEND))}/${mid})`,
  ); // Discord can link a DM
  expect(lines[0]).toContain('> Hi, how many trees offset 1 MW?');
  expect(copyState(task, mid)).toBe('copied');
});

test('what is said in the thread afterwards is copied in order and edits follow', async () => {
  await say('Hi, how many trees offset 1 MW?', { channel: dmOf(FRIEND), by: FRIEND });
  const task = onlyTask();
  const follow = await say('and per year?', { channel: dmOf(FRIEND), by: FRIEND, reply: task.thread_ts });
  api.calls.length = 0;
  await agentSends(task, [{ type: 'message', to: 'colleague', text: 'About 3,000 trees a year.' }]);
  const seen = copies(task);
  expect(seen.some((b) => b.includes('3,000'))).toBe(true);
  expect(new Set(Object.values(task.mirror?.copies ?? {}).map((c) => c.state))).toEqual(new Set(['copied'])); // its own lines too
  expect(copyState(task, follow)).toBe('copied');
  // the colleague edits their message: its copy is changed in place and marked edited
  api.calls.length = 0;
  await feed(api.edit(raw(dmOf(FRIEND)), follow, 'and per month?'));
  await settled(task);
  const edits = api.of('PATCH').filter(([, , b]) => body(b).includes('per month'));
  expect(edits).toHaveLength(1);
  expect(edits[0]?.[1]).toStartWith(`/channels/${raw(ownerDm())}/messages/`);
  expect(body(edits[0]?.[2])).toContain('_edited_');
  expect(body(edits[0]?.[2])).toContain('> and per month?');
  expect(copyState(task, follow)).toBe('edited');
  // a sync with nothing new changes nothing
  api.calls.length = 0;
  await mirror.sync(task);
  expect(api.calls.filter(([m]) => m === 'POST' || m === 'PATCH')).toEqual([]);
});

test('a message the colleague deletes is marked deleted in the copy', async () => {
  await say('Hi, how many trees offset 1 MW?', { channel: dmOf(FRIEND), by: FRIEND });
  const task = onlyTask();
  const oops = await say('oops wrong chat', { channel: dmOf(FRIEND), by: FRIEND, reply: task.thread_ts });
  expect(copyState(task, oops)).toBe('copied');
  expect(chat.knowsDeletions(dmOf(FRIEND))).toBe(true);
  api.calls.length = 0;
  await feed(api.remove(raw(dmOf(FRIEND)), oops)); // Discord says it is gone
  await settled(task);
  expect(copyState(task, oops)).toBe('deleted');
  expect(everyBody()).toContain('deleted');
});

function everyBody(): string {
  return api.calls
    .filter(([m]) => m === 'PATCH' || m === 'POST')
    .map(([, , b]) => body(b))
    .join('\n');
}

test('a copy Discord says is gone is posted again once', async () => {
  await say('Hi, how many trees offset 1 MW?', { channel: dmOf(FRIEND), by: FRIEND });
  const task = onlyTask();
  const follow = await say('and per year?', { channel: dmOf(FRIEND), by: FRIEND, reply: task.thread_ts });
  api.calls.length = 0;
  api.fail('PATCH', /messages/, apiError(404, 10008, 'Unknown Message'));
  await feed(api.edit(raw(dmOf(FRIEND)), follow, 'and per month?'));
  await settled(task);
  expect(copies(task).filter((b) => b.includes('per month'))).toHaveLength(1); // posted again, as the copy was gone
  expect(copyState(task, follow)).toBe('edited');
  expect(chat.gone(OWNER, 'Unknown Message')).toBe(true);
  expect(chat.gone(OWNER, 'You are being rate limited')).toBe(false);
});

test('the owner talking in the private chain is not sent to the colleague', async () => {
  await say('Please summarise the invoices', { channel: dmOf(FRIEND), by: FRIEND });
  const task = onlyTask();
  const privateRoot = String(task.case?.private.ts);
  machine.endTurn(task, 'answered'); // while a turn runs, the owner's words queue
  api.calls.length = 0;
  await say('be careful with this one', { reply: privateRoot });
  expect(sent(raw(dmOf(FRIEND)))).toEqual([]); // nothing reached the colleague
  expect(copies(task).some((b) => b.includes('be careful'))).toBe(false); // nor the copy of their thread
  expect(ledger.items(task).some((i) => (i.text ?? '').includes('be careful'))).toBe(true); // the agent got it
  expect(machine.running(task)).toBe(true);
  expect(t3log.sent.at(-1)?.[1]).toContain('be careful');
});

test('a colleague tagging the bot in a server channel is a case with a real thread there', async () => {
  const mid = await say(`${BOT} what is the build status?`, { channel: SERVER, by: FRIEND });
  const task = onlyTask();
  expect([task.channel, task.thread_ts]).toEqual([SERVER, mid]);
  expect(api.of('POST', /threads$/)).toHaveLength(1); // the colleague's side is a thread of the channel
  expect(task.case?.copy?.ch).toBe(ownerDm()); // the owner's two chains are in their own DM
  const lines = copies(task).filter((b) => b.includes('build status'));
  expect(lines).toHaveLength(1);
  expect(lines[0]?.startsWith('**Alex**')).toBe(true);
  expect(lines[0]).toContain('general'); // where: the channel's name
  // their follow-up in the thread reaches the copy
  await say(`${BOT} and the deploy?`, { channel: mid, by: FRIEND });
  expect(copies(task).some((b) => b.includes('and the deploy?'))).toBe(true);
});

test('the copy of a thread the bot cannot read back is skipped, not deleted', async () => {
  await say('Hi there', { channel: dmOf(FRIEND), by: FRIEND });
  const task = onlyTask();
  api.fail('GET', new RegExp(`/channels/${raw(dmOf(FRIEND))}/messages`), apiError(403, 50001, 'Missing Access'));
  api.fail('GET', new RegExp(`/channels/${raw(dmOf(FRIEND))}/messages`), apiError(403, 50001, 'Missing Access'));
  await mirror.sync(task);
  expect(Object.values(task.mirror?.copies ?? {}).every((c) => c.state === 'copied')).toBe(true);
});

test('the head of a case chain is edited where it was posted', async () => {
  await say('Hi there', { channel: dmOf(FRIEND), by: FRIEND });
  const task = onlyTask();
  const c = task.case;
  if (!c?.private || !c.copy) throw new Error('no case chains');
  api.calls.length = 0;
  expect(await chat.update(c.private.ch, c.private.ts, 'new head')).toBeTruthy();
  const edits = api.of('PATCH');
  expect(edits).toHaveLength(1);
  expect(edits[0]?.[1]).toBe(`/channels/${raw(ownerDm())}/messages/${c.private.ts}`);
  expect(body(edits[0]?.[2])).toContain('new head');
});
