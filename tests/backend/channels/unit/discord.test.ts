import { fresh } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_FILES, config } from '#tests/backend/support/companion/env.ts';
import * as fmt from '@agentlab/platform/chat/discord/format';
import { DiscordTransport, MAX_UPLOAD, cmp, madeAt, snowflake } from '@agentlab/platform/chat/discord/transport';
import type { Action, Button, Message } from '#backend/src/features/tasks/index.ts';
import {
  BOT_ID,
  FRIEND,
  GENERAL,
  GUILD_ID,
  OTHER,
  OWNER_ID,
  STRANGER,
  FakeDiscord,
  FakeStore,
  apiError,
} from '@agentlab/platform/chat/discord/fake';
import { channelContext } from '#backend/src/features/channels/utils/companion-context.ts';

// A promise's failure as text ('' when it didn't fail).
async function failure(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return '';
  } catch (error) {
    return error instanceof Error ? error.message : 'failed';
  }
}
const BOT = `<@${BOT_ID}>`;
const OWNER_Q = `discord:${OWNER_ID}`;

let api: FakeDiscord;
let store: FakeStore;
let dc: DiscordTransport;
let inbox: Message[];
let changes: [string, string][];
let tmp: string;

function transport(fake: FakeDiscord, st: FakeStore): DiscordTransport {
  const t = new DiscordTransport(channelContext('discord'), {
    link: fake,
    store: st,
    token: 'TEST-TOKEN',
    files: join(tmp, 'files'),
  });
  t.fetchBytes = fake.fetchBytes;
  return t;
}

beforeEach(async () => {
  await fresh();
  config.OWNERS.set('discord', OWNER_Q);
  tmp = mkdtempSync(join(tmpdir(), 'dc-test-'));
  api = new FakeDiscord();
  store = new FakeStore();
  dc = transport(api, store);
  await dc.connect();
  api.calls = [];
  inbox = [];
  changes = [];
  dc.onMessage((m) => {
    inbox.push(m);
  });
  dc.onChange((ch, ts) => changes.push([ch, ts]));
});

afterEach(async () => {
  await dc.close();
  config.OWNERS.delete('discord');
});

function file(name: string, data: string): string {
  const p = join(tmp, name);
  writeFileSync(p, data);
  return p;
}

// --- ids -----------------------------------------------------------------------------------------------------------

test('channels and users are handed out as discord:<snowflake>, message ids stay raw', async () => {
  await dc.handlePacket(api.human(GENERAL, `${BOT} hello`));
  const m = inbox[0];
  expect(m?.channel).toBe(`discord:${GENERAL}`);
  expect(m?.user).toBe(OWNER_Q);
  expect(m?.ts).toMatch(/^\d{18,19}$/);
  expect(m?.thread).toBeNull();
  expect(dc.botUser()).toBe(`discord:${BOT_ID}`);
  expect(dc.mention(OWNER_Q)).toBe(`<@${OWNER_ID}>`); // Discord is called with the raw id
  expect(dc.mention(OWNER_ID)).toBe(`<@${OWNER_ID}>`);
  expect(dc.dmOwner()).toMatch(/^discord:\d+$/);
  expect(dc.channels().map((c) => c.id)).toEqual([`discord:${OTHER}`, `discord:${GENERAL}`].sort());
});

test('only the raw snowflake reaches the REST calls', async () => {
  const ts = await dc.post(`discord:${GENERAL}`, null, 'hi');
  expect(ts).not.toBeNull();
  const [channel] = api.posted()[0] ?? [''];
  expect(channel).toBe(GENERAL);
  await dc.react(`discord:${GENERAL}`, ts ?? '', ':eyes:');
  await dc.delete(`discord:${GENERAL}`, ts ?? '');
  for (const [, route] of api.calls) expect(route).not.toContain('discord:');
});

test('ts values compare as numbers that grow with time, and the exact time is in the snowflake', () => {
  const ids = [1, 2, 3, 4].map(() => api.id());
  expect(ids.map(Number)).toEqual(ids.map(Number).toSorted((a, b) => a - b));
  expect(Number(ids[1])).toBeGreaterThan(Number(ids[0]));
  expect([...ids].sort(cmp)).toEqual(ids);
  expect(cmp('9', '10')).toBe(-1); // exact, not text order
  expect(madeAt(ids[0] ?? '')).toBe(api.at(ids[0] ?? ''));
  expect(madeAt(snowflake(1_800_000_000_000))).toBe(1_800_000_000_000);
  expect(dc.sentAt({ ts: ids[2] ?? '' } as never)).toBe(api.at(ids[2] ?? ''));
});

test('Number() keeps the order of snowflakes a millisecond apart (the core compares ts that way)', () => {
  let id = 1_800_000_000_000n;
  const stamps: string[] = [];
  for (let i = 0; i < 2000; i++) {
    id += BigInt(1 + (i % 7)); // ms apart, any worker bits and sequence
    stamps.push(String(((id - 1420070400000n) << 22n) | BigInt((i * 977) % 4096)));
  }
  for (let i = 1; i < stamps.length; i++) expect(Number(stamps[i])).toBeGreaterThan(Number(stamps[i - 1]));
});

// --- connection ----------------------------------------------------------------------------------------------------

test('connect finds the bot, opens the owner DM and reads the owner server', () => {
  expect(dc.me?.id).toBe(BOT_ID);
  expect(dc.paired()).toBe(true);
  expect(dc.isDm(dc.dmOwner())).toBe(true);
  expect(dc.isDm(`discord:${GENERAL}`)).toBe(false);
  expect(dc.channelName(`discord:${GENERAL}`)).toBe('general');
  expect(dc.channelRef(`discord:${GENERAL}`)).toBe(`<#discord:${GENERAL}>`); // the core reads the id back out of it
  expect(dc.workspace()).toContain('discord.com');
});

test('serve logs in and waits for the gateway; a refused login is an error', async () => {
  await dc.serve();
  expect(api.loggedIn).toBe(true);
  expect(dc.connected()).toBe(true);
  const bad = transport(Object.assign(new FakeDiscord(), { loginError: 'Used disallowed intents' }), store);
  expect(await failure(bad.serve())).toContain('disallowed intents');
  expect(bad.connected()).toBe(false);
  expect(bad.connectionError()).toContain('disallowed intents');
});

test('a server the owner is not in is ignored; the owner in it counts', async () => {
  api.members.delete(OWNER_ID);
  dc.reset();
  await dc.connect();
  await dc.handlePacket(api.human(GENERAL, `${BOT} hi`, { by: STRANGER }));
  expect(inbox).toEqual([]);
  expect(dc.channels()).toEqual([]);
});

// --- checkSetup ----------------------------------------------------------------------------------------------------

test('checkSetup is quiet when the intent and permissions are there', async () => {
  expect(await dc.checkSetup()).toEqual([]);
});

test('checkSetup names a missing privileged intent and its fix', async () => {
  api.flags = 0;
  dc.reset();
  await dc.connect();
  const [problem] = await dc.checkSetup();
  expect(problem?.[0]).toContain('Message Content intent is off');
  expect(problem?.[1]).toContain('Privileged Gateway Intents');
});

test('checkSetup names missing permissions of the invite', async () => {
  api.roles = [{ id: GUILD_ID, permissions: String(1n << 10n) }]; // only View Channels
  dc.reset();
  await dc.connect();
  const problems = await dc.checkSetup();
  expect(problems).toHaveLength(1);
  expect(problems[0]?.[0]).toContain('Send Messages');
  expect(problems[0]?.[0]).toContain('Create Public Threads');
  expect(problems[0]?.[0]).toContain('Team');
});

test('checkSetup flags an owner file that is no snowflake', async () => {
  config.OWNERS.set('discord', 'discord:sam');
  const problems = await dc.checkSetup();
  expect(problems.some(([w]) => w.includes('not a Discord user id'))).toBe(true);
});

test('a channel the bot cannot write in is listed as one it is not a member of', async () => {
  api.lock(OTHER);
  dc.reset();
  await dc.connect();
  const rows = Object.fromEntries(dc.channels().map((c) => [c.name, c.member]));
  expect(rows).toEqual({ general: true, random: false });
  expect(await dc.botIn(`discord:${OTHER}`)).toBe(false);
  expect(await dc.botIn(`discord:${GENERAL}`)).toBe(true);
});

// --- incoming messages ---------------------------------------------------------------------------------------------

test('a mention in a channel reaches the handler without the mention in its text', async () => {
  await dc.handlePacket(api.human(GENERAL, `${BOT} what is the build status?`));
  expect(inbox).toHaveLength(1);
  expect(inbox[0]?.text).toBe('what is the build status?');
  expect(inbox[0]?.raw_text).toContain(BOT);
  expect(inbox[0]?.mentioned).toBe(true);
  expect(inbox[0]?.dm).toBe(false);
  await dc.handlePacket(api.human(GENERAL, 'lunch anyone?'));
  expect(inbox[1]?.mentioned).toBe(false); // delivered; the routing ignores it
});

test('the bots, itself, system messages and repeats are dropped', async () => {
  await dc.handlePacket(
    api.human(GENERAL, 'beep', { by: { id: '1100000000000000555', username: 'b', global_name: null, bot: true } }),
  );
  const mine = await dc.post(`discord:${GENERAL}`, null, 'mine');
  await dc.handlePacket({ t: 'MESSAGE_CREATE', d: api.in(GENERAL).find((m) => m['id'] === mine) ?? {} });
  await dc.handlePacket(api.human(GENERAL, 'pinned something', { type: 6 }));
  const hi = api.human(GENERAL, `${BOT} hi`);
  await dc.handlePacket(hi);
  await dc.handlePacket(hi);
  expect(inbox.map((m) => m.text)).toEqual(['hi']);
});

test('two people of one name are listed by id and username, or the one the task is about is picked', async () => {
  const other = { ...FRIEND, id: '1100000000000000004', username: 'alex.two', avatar: null };
  await dc.handlePacket(api.human(GENERAL, `${BOT} hi`, { by: FRIEND }));
  await dc.handlePacket(api.human(GENERAL, `${BOT} hi`, { by: other }));
  const [id, why] = dc.findUser('Alex');
  expect(id).toBeNull();
  expect(why).toContain(`Alex (${FRIEND.id})`); // its @alex is the name again: not repeated
  expect(why).toContain(`Alex (${other.id}, @alex.two)`);
  expect(dc.findUser('Alex', [other.id])).toEqual([`discord:${other.id}`, '']);
  expect(dc.findUser('Alex', [`discord:${FRIEND.id}`])).toEqual([`discord:${FRIEND.id}`, '']);
});

test('people are remembered with their names and avatars; colleagues are those seen in the owner server', async () => {
  await dc.handlePacket(api.human(GENERAL, `${BOT} hi`, { by: FRIEND }));
  expect(dc.name(`discord:${FRIEND.id}`)).toBe('Alex');
  expect(dc.avatar(`discord:${FRIEND.id}`)).toContain(`/avatars/${FRIEND.id}/`);
  expect(dc.colleagues().map((c) => [c.id, c.name])).toEqual([[`discord:${FRIEND.id}`, 'Alex (@alex)']]);
  expect(dc.findUser('alex')).toEqual([`discord:${FRIEND.id}`, '']);
  expect(dc.findUser(`<@${FRIEND.id}>`)).toEqual([`discord:${FRIEND.id}`, '']);
  expect(dc.findUser('Nobody')[0]).toBeNull();
  expect((await dc.userByEmail('alex@example.test'))[1]).toBe(
    'Discord does not look people up by email: use their name or id.',
  );
  // a new process knows them again
  const again = transport(new FakeDiscord(), store);
  await again.connect();
  expect(again.name(`discord:${FRIEND.id}`)).toBe('Alex');
});

test('a DM is a DM; strangers in a DM are delivered for the routing to refuse', async () => {
  const dm = dc.dmOwner().slice(8);
  await dc.handlePacket(api.human(dm, 'hello'));
  expect(inbox[0]).toMatchObject({ dm: true, channel: `discord:${dm}`, thread: null, mentioned: false });
  const theirs = api.dm(STRANGER.id);
  await dc.handlePacket(api.human(theirs, 'let me in', { by: STRANGER }));
  expect(inbox[1]).toMatchObject({ dm: true, user: `discord:${STRANGER.id}` });
  expect(dc.PUBLIC_BOT).toBe(true);
});

test('readable and ask turn Discord markup into plain text', async () => {
  await dc.handlePacket(api.human(GENERAL, `${BOT} hi`, { by: FRIEND }));
  expect(dc.readable(`ask <@${FRIEND.id}> in <#${GENERAL}> about <:ok:123456789012345678> <https://x.dev/a>`)).toBe(
    'ask @Alex in #general about :ok: https://x.dev/a',
  );
  // what the agent reads keeps the id of a mention, to write as "to"
  expect(dc.ask(`<@!${BOT_ID}> summarise <@${FRIEND.id}>'s PR`)).toBe(`summarise @Alex (${FRIEND.id})'s PR`);
});

// --- threads and reply chains --------------------------------------------------------------------------------------

test('in a server channel a thread is a Discord thread started from the root message', async () => {
  const root = api.human(GENERAL, `${BOT} look at the build`);
  await dc.handlePacket(root);
  const ts = String((root.d as { id: string }).id);
  const thread = await dc.threadFor(`discord:${GENERAL}`, ts, ':robot_face: Look at the build');
  expect(thread).toBe(ts); // a thread's id is its starter message's
  const [, route, body] = api.of('POST', /threads$/)[0] ?? [];
  expect(route).toBe(`/channels/${GENERAL}/messages/${ts}/threads`);
  expect(String(body?.['name'])).toBe('🤖 Look at the build');
  api.calls = [];
  const posted = await dc.post(`discord:${GENERAL}`, thread, 'on it');
  expect(api.posted()[0]?.[0]).toBe(ts); // into the thread's channel
  expect(api.posted()[0]?.[1]['message_reference']).toBeUndefined();
  expect(api.in(ts).some((m) => m['id'] === posted)).toBe(true);
  // a second ask for the same thread makes none
  expect(await dc.threadFor(`discord:${GENERAL}`, ts, 'again')).toBe(ts);
  expect(api.of('POST', /threads$/)).toEqual([]);
});

test('what is written in a thread arrives as channel = the parent, thread = the starter id', async () => {
  const root = api.human(GENERAL, `${BOT} look`);
  await dc.handlePacket(root);
  const ts = String((root.d as { id: string }).id);
  await dc.threadFor(`discord:${GENERAL}`, ts, 'look');
  await dc.handlePacket(api.human(ts, `${BOT} and the tests?`));
  expect(inbox[1]).toMatchObject({
    channel: `discord:${GENERAL}`,
    thread: ts,
    dm: false,
    mentioned: true,
    text: 'and the tests?',
  });
  // a message the bot sent into the thread is found for edits and links after a restart
  const reply = (await dc.post(`discord:${GENERAL}`, ts, 'working')) ?? '';
  dc.flush(true);
  const again = transport(api, store);
  await again.connect();
  api.calls = [];
  expect(await again.update(`discord:${GENERAL}`, reply, 'done')).toBe(true);
  expect(api.of('PATCH')[0]?.[1]).toBe(`/channels/${ts}/messages/${reply}`);
  expect(again.link(`discord:${GENERAL}`, reply)).toBe(`https://discord.com/channels/${GUILD_ID}/${ts}/${reply}`);
});

test('startThread posts the head message and starts the thread from it', async () => {
  const [thread, ts] = await dc.startThread(`discord:${GENERAL}`, 'Weekly digest', 'Here is the digest');
  expect(thread).toBe(ts);
  expect(api.of('POST', /threads$/)).toHaveLength(1);
  const dm = dc.dmOwner();
  api.calls = [];
  const [t2, ts2] = await dc.startThread(dm, 'Digest', 'Here is the digest');
  expect(t2).toBe(ts2); // a DM has no threads: the head message roots a reply chain
  expect(api.of('POST', /threads$/)).toEqual([]);
});

test('a thread that cannot be made falls back to a reply chain', async () => {
  api.fail('POST', /threads$/, apiError(403, 50013, 'Missing Permissions'));
  const root = api.human(GENERAL, `${BOT} look`);
  await dc.handlePacket(root);
  const ts = String((root.d as { id: string }).id);
  expect(await dc.threadFor(`discord:${GENERAL}`, ts, 'look')).toBe(ts);
  api.calls = [];
  await dc.post(`discord:${GENERAL}`, ts, 'on it');
  const posted = api.posted()[0];
  if (!posted) throw new Error('nothing was posted');
  const [channel, body] = posted;
  expect(channel).toBe(GENERAL);
  expect(body['message_reference']).toEqual({ message_id: ts, fail_if_not_exists: false });
});

test('in a DM a thread is the root of a reply chain: posts reply to it, replies to anything in it map back', async () => {
  const dm = dc.dmOwner();
  const raw = dm.slice(8);
  const first = api.human(raw, 'summarise the invoices');
  await dc.handlePacket(first);
  const root = String((first.d as { id: string }).id);
  expect(inbox[0]?.thread).toBeNull(); // a top-level message
  expect(await dc.threadFor(dm, root, 'Invoices')).toBe(root);
  const status = (await dc.post(dm, root, 'thinking')) ?? '';
  const posted = api.posted()[0];
  if (!posted) throw new Error('nothing was posted');
  const [channel, body] = posted;
  expect(channel).toBe(raw);
  expect(body['message_reference']).toEqual({ message_id: root, fail_if_not_exists: false });
  // the owner replies to the bot's line (a chain of two): the thread is the root
  await dc.handlePacket(api.human(raw, 'and the dead letters', { reply: status }));
  expect(inbox[1]?.thread).toBe(root);
  // ...and to that reply: still the root, found by following the references with no cache
  const fresh2 = transport(api, store);
  await fresh2.connect();
  fresh2.onMessage((m) => {
    inbox.push(m);
  });
  await fresh2.handlePacket(api.human(raw, 'thanks', { reply: String(api.in(raw).at(-1)?.['id']) }));
  expect(inbox[2]?.thread).toBe(root);
});

test('replies reads a thread, its root first, without the starter stub', async () => {
  const root = api.human(GENERAL, `${BOT} look`);
  await dc.handlePacket(root);
  const ts = String((root.d as { id: string }).id);
  await dc.threadFor(`discord:${GENERAL}`, ts, 'look');
  await dc.post(`discord:${GENERAL}`, ts, 'on it');
  await dc.handlePacket(api.human(ts, 'and then', { by: FRIEND }));
  const msgs = (await dc.replies(`discord:${GENERAL}`, ts)) ?? [];
  expect(msgs.map((m) => m.raw_text)).toEqual([`${BOT} look`, 'on it', 'and then']);
  expect(msgs.map((m) => m.me)).toEqual([false, true, false]);
  expect(msgs[2]).toMatchObject({
    user: `discord:${FRIEND.id}`,
    name: 'Alex',
    bot: false,
    deleted: false,
    notice: false,
  });
  expect(msgs.map((m) => m.ts)).toEqual(msgs.map((m) => m.ts).toSorted(cmp));
});

test('replies reads a reply chain from the DM history', async () => {
  const dm = dc.dmOwner();
  const raw = dm.slice(8);
  const a = api.human(raw, 'first task');
  api.human(raw, 'another thing');
  const rootId = String((a.d as { id: string }).id);
  const bot = (await dc.post(dm, rootId, 'on it')) ?? '';
  api.human(raw, 'and also', { reply: bot });
  const msgs = (await dc.replies(dm, rootId)) ?? [];
  expect(msgs.map((m) => m.raw_text)).toEqual(['first task', 'on it', 'and also']);
});

test('replies is null when the channel cannot be read', async () => {
  expect(await dc.replies('discord:1400000000000009999', '1')).toBeNull();
});

test('threadMessages: the thread, a thread since a message, or the minutes before a new message', async () => {
  api.human(GENERAL, 'earlier');
  const b = api.human(GENERAL, `${BOT} now`);
  const bid = String((b.d as { id: string }).id);
  const ctx = await dc.threadMessages(`discord:${GENERAL}`, bid, bid);
  expect(ctx.map((m) => m.raw_text)).toEqual(['earlier', `${BOT} now`]);
  await dc.threadFor(`discord:${GENERAL}`, bid, 'now');
  const reply = (await dc.post(`discord:${GENERAL}`, bid, 'on it')) ?? '';
  const c = api.human(bid, 'more');
  const whole = await dc.threadMessages(`discord:${GENERAL}`, bid, String((c.d as { id: string }).id));
  expect(whole.map((m) => m.raw_text)).toEqual([`${BOT} now`, 'on it', 'more']);
  const since = await dc.threadMessages(`discord:${GENERAL}`, bid, String((c.d as { id: string }).id), reply);
  expect(since.map((m) => m.raw_text)).toEqual(['on it', 'more']);
});

// --- sending -------------------------------------------------------------------------------------------------------

test('post renders Markdown the Discord way and never pings everyone', async () => {
  await dc.post(`discord:${GENERAL}`, null, 'plain', {
    md: '## Title\n#### Deep\n__bold__ and **bold**\n* item\n:white_check_mark: ok @everyone <@' + FRIEND.id + '>',
  });
  const body = api.posted()[0]?.[1] ?? {};
  expect(body['content']).toBe(
    '## Title\n### Deep\n**bold** and **bold**\n- item\n✅ ok @everyone <@' + FRIEND.id + '>',
  );
  expect(body['allowed_mentions']).toEqual({ parse: [], users: [FRIEND.id] }); // only the person tagged on purpose
  expect(body['flags']).toBe(4); // no link previews
  await dc.post(`discord:${GENERAL}`, null, 'see https://x.dev', { previews: true });
  expect(api.posted()[1]?.[1]['flags']).toBe(0);
});

test('a note is a small grey line under the text; a note alone stands by itself', async () => {
  await dc.post(`discord:${GENERAL}`, null, 'x', { md: 'The answer', note: ':seedling: took 3 s' });
  expect(api.posted()[0]?.[1]['content']).toBe('The answer\n-# 🌱 took 3 s');
  const ts = (await dc.noteOnly(`discord:${GENERAL}`, null, ':seedling: thinking')) ?? '';
  expect(api.posted()[1]?.[1]['content']).toBe('-# 🌱 thinking');
  api.calls = [];
  await dc.endLine(`discord:${GENERAL}`, ts, 'ignored', ':white_check_mark: Done');
  expect(api.of('PATCH')[0]?.[2]?.['content']).toBe('-# ✅ Done');
  expect(await dc.post(`discord:${GENERAL}`, null, 'a plain text')).not.toBeNull();
  expect(api.posted().at(-1)?.[1]['content']).toBe('a plain text');
});

test('a long text is split under 2000 characters, code fences closed and reopened, the ts is the first piece', async () => {
  const code = '```ts\n' + Array.from({ length: 300 }, (_, i) => `const line${i} = ${i};`).join('\n') + '\n```';
  const ts = await dc.post(`discord:${GENERAL}`, null, 'x', { md: `intro\n\n${code}` });
  const pieces = api.posted().map(([, b]) => String(b['content']));
  expect(pieces.length).toBeGreaterThan(2);
  for (const p of pieces) expect(p.length).toBeLessThanOrEqual(2000);
  for (const p of pieces.slice(0, -1).filter((x) => x.includes('```')))
    expect((p.match(/```/g) ?? []).length % 2).toBe(0);
  expect(ts).toBe(String(api.in(GENERAL)[0]?.['id']));
  expect(fmt.chunks('😀'.repeat(1500)).every((p) => p.length <= 2000)).toBe(true); // astral characters count twice
});

test('buttons are components on the last piece of a split text, and the ts is that piece', async () => {
  const text = Array.from({ length: 120 }, (_, i) => `line number ${i} of the long answer`).join('\n');
  const ts = await dc.post(`discord:${GENERAL}`, null, 'x', {
    md: text,
    buttons: [['approve', 'Approve', 'k1', 'primary']],
  });
  const sent = api.posted();
  expect(sent.length).toBeGreaterThan(1);
  expect(sent[0]?.[1]['components']).toBeUndefined();
  expect(sent.at(-1)?.[1]['components']).toBeDefined();
  expect(ts).toBe(String(api.in(GENERAL).at(-1)?.['id']));
});

test('buttons: styles, rows of five, 100-character custom ids with long values stored', async () => {
  const many: Button[] = Array.from({ length: 7 }, (_, i) => [
    'act',
    `Button ${i}`,
    `v${i}`,
    i === 0 ? 'primary' : i === 1 ? 'danger' : null,
  ]);
  const ts = (await dc.post(`discord:${GENERAL}`, null, 'x', { md: 'pick', buttons: many })) ?? '';
  const rows = api.posted()[0]?.[1]['components'] as {
    type: number;
    components: { style: number; custom_id: string; label: string }[];
  }[];
  expect(rows.map((r) => r.components.length)).toEqual([5, 2]);
  expect(rows[0]?.components.map((b) => b.style)).toEqual([1, 4, 2, 2, 2]);
  expect(rows[0]?.components[0]?.custom_id).toBe('act|v0');
  // a value that doesn't fit is stored under a short id, and survives a restart
  const big = 'x'.repeat(300);
  await dc.update(`discord:${GENERAL}`, ts, 'x', { md: 'pick', buttons: [['act', 'Long', big, null]] });
  const id = api.buttons(GENERAL, ts)[0] ?? '';
  expect(id.length).toBeLessThanOrEqual(100);
  expect(id.startsWith('#')).toBe(true);
  dc.flush(true);
  const again = transport(api, store);
  await again.connect();
  again.load();
  expect(again.decode(id)).toEqual(['act', big]);
  expect(dc.decode('act|v1')).toEqual(['act', 'v1']);
  expect(dc.decode('#gone')).toBeNull();
});

test('a button press is acknowledged and handed to its handler as an Action', async () => {
  const seen: Action[] = [];
  dc.onAction(/^approve/, (a) => {
    seen.push(a);
  });
  const ts =
    (await dc.post(`discord:${GENERAL}`, null, 'x', {
      md: 'ok?',
      buttons: [['approve', 'Approve', 'draft-1', 'primary']],
    })) ?? '';
  const press = api.press('approve|draft-1', GENERAL, ts);
  await dc.handlePacket(press);
  await dc.handlePacket(press); // Discord may redeliver
  expect(seen).toEqual([
    { action: 'approve', value: 'draft-1', user: OWNER_Q, channel: `discord:${GENERAL}`, ts, thread: null },
  ]);
  const ack = api.of('POST', /\/callback$/);
  expect(ack).toHaveLength(1);
  expect(ack[0]?.[2]).toEqual({ type: 6 });
  // a button whose stored value is gone says so, and runs nothing
  await dc.handlePacket(api.press('#gone', GENERAL, ts));
  expect(seen).toHaveLength(1);
  expect(api.of('POST', /\/callback$/)[1]?.[2]).toMatchObject({ type: 4, data: { flags: 64 } });
});

test('a press inside a thread reports the parent channel and the thread', async () => {
  const seen: Action[] = [];
  dc.onAction('go', (a) => {
    seen.push(a);
  });
  const root = api.human(GENERAL, `${BOT} x`);
  const ts = String((root.d as { id: string }).id);
  await dc.handlePacket(root);
  await dc.threadFor(`discord:${GENERAL}`, ts, 'x');
  const card = (await dc.post(`discord:${GENERAL}`, ts, 'card', { buttons: [['go', 'Go', '1', null]] })) ?? '';
  await dc.handlePacket(api.press('go|1', ts, card));
  expect(seen[0]).toMatchObject({ channel: `discord:${GENERAL}`, thread: ts, ts: card });
});

test('update edits in place, with the buttons gone when none are given', async () => {
  const ts = (await dc.post(`discord:${GENERAL}`, null, 'x', { md: 'v1', buttons: [['a', 'A', '1', null]] })) ?? '';
  expect(await dc.update(`discord:${GENERAL}`, ts, 'x', { md: 'v2' })).toBe(true);
  expect(api.in(GENERAL)[0]).toMatchObject({ content: 'v2', components: [] });
  expect(changes.at(-1)).toEqual([`discord:${GENERAL}`, ts]);
  expect(await dc.update(`discord:${GENERAL}`, '1', 'x', { md: 'v3' })).toBe(false);
  expect(dc.lastError()).toContain('Unknown Message');
  expect(dc.GONE.some((g) => dc.lastError().includes(g))).toBe(true);
  await dc.update(`discord:${GENERAL}`, ts, 'x', { md: 'y'.repeat(5000) });
  expect(String(api.in(GENERAL)[0]?.['content']).length).toBeLessThanOrEqual(2000);
});

test('a failed send is null with its reason kept, and never throws', async () => {
  api.lock(GENERAL);
  expect(await dc.post(`discord:${GENERAL}`, null, 'hello')).toBeNull();
  expect(dc.lastError()).toContain('Missing Permissions');
  api.reset();
  api.fail('POST', /messages$/, apiError(500, 0, 'oops'));
  expect(await dc.post(`discord:${GENERAL}`, null, 'hello')).not.toBeNull(); // retried once
  expect(dc.lastError()).toBe('');
});

test('the bot token never reaches an error or a log', async () => {
  api.fail('POST', /messages$/, apiError(401, 0, 'bad token TEST-TOKEN'));
  await dc.post(`discord:${GENERAL}`, null, 'hello');
  expect(dc.lastError()).not.toContain('TEST-TOKEN');
  expect(dc.lastError()).toContain('<token>');
});

test('react maps Slack names to emoji; remove and unknown names are quiet', async () => {
  const ts = (await dc.post(`discord:${GENERAL}`, null, 'x')) ?? '';
  api.calls = [];
  await dc.react(`discord:${GENERAL}`, ts, ':eyes:');
  await dc.react(`discord:${GENERAL}`, ts, 'eyes', true);
  await dc.react(`discord:${GENERAL}`, ts, 'no_such_name');
  const [put, del] = api.calls;
  expect(put?.[0]).toBe('PUT');
  expect(put?.[1]).toBe(`/channels/${GENERAL}/messages/${ts}/reactions/${encodeURIComponent('👀')}/@me`);
  expect(del?.[0]).toBe('DELETE');
  expect(api.calls).toHaveLength(2);
});

test('delete removes the bot message, counts one already gone as deleted, and reports a refusal', async () => {
  const ts = (await dc.post(`discord:${GENERAL}`, null, 'x')) ?? '';
  expect(await dc.delete(`discord:${GENERAL}`, ts)).toBe(true);
  expect(api.in(GENERAL)).toEqual([]);
  expect(await dc.delete(`discord:${GENERAL}`, ts)).toBe(true);
  api.fail('DELETE', /messages/, apiError(403, 50013, 'Missing Permissions'));
  expect(await dc.delete(`discord:${GENERAL}`, ts)).toBe(false);
});

// --- edits and deletions -------------------------------------------------------------------------------------------

test('edits and deletions are reported to onChange, with the thread', async () => {
  const m = api.human(GENERAL, 'draft');
  await dc.handlePacket(m);
  const id = String((m.d as { id: string }).id);
  changes.length = 0;
  await dc.handlePacket(api.edit(GENERAL, id, 'draft, edited'));
  expect(changes).toEqual([[`discord:${GENERAL}`, id]]);
  expect(inbox).toHaveLength(1); // an edit of untagged words is not a new message
  changes.length = 0;
  await dc.handlePacket(api.remove(GENERAL, id));
  expect(changes).toEqual([[`discord:${GENERAL}`, id]]);
  expect(dc.KNOWS_DELETIONS).toBe(true);
  // in a thread
  await dc.threadFor(`discord:${GENERAL}`, id, 'x').catch(() => '');
  api.thread(GENERAL, id);
  const inside = api.human(id, 'inside');
  await dc.handlePacket(inside);
  changes.length = 0;
  await dc.handlePacket(api.remove(id, String((inside.d as { id: string }).id)));
  expect(changes).toEqual([[`discord:${GENERAL}`, id]]);
  // a deleted message is gone from what is read back
  expect((await dc.replies(`discord:${GENERAL}`, id))?.map((x) => x.raw_text) ?? []).not.toContain('inside');
});

test('an edit that adds the tag counts as a new tagged message, once', async () => {
  const m = api.human(GENERAL, 'can someone look at this');
  await dc.handlePacket(m);
  const id = String((m.d as { id: string }).id);
  expect(inbox[0]?.mentioned).toBe(false);
  const edit = api.edit(GENERAL, id, `${BOT} can someone look at this`);
  await dc.handlePacket(edit);
  await dc.handlePacket(edit);
  expect(inbox).toHaveLength(2);
  expect(inbox[1]).toMatchObject({ ts: id, mentioned: true });
  expect((await dc.threadMessages(`discord:${GENERAL}`, id, id)).at(-1)?.edited).toBe(true);
});

// --- files ---------------------------------------------------------------------------------------------------------

test('attachments of a message are files carrying the discord_attachment key', async () => {
  await dc.handlePacket(api.human(GENERAL, `${BOT} look`, { files: [{ name: 'invoice 1.pdf', data: '%PDF' }] }));
  const f = inbox[0]?.files[0] ?? {};
  expect(String(f['discord_attachment'])).toStartWith('https://cdn.discordapp.com/');
  expect(f).toMatchObject({ name: 'invoice 1.pdf', size: 4 });
});

test('download saves attachments for the agent, naming clashes apart', async () => {
  await dc.handlePacket(
    api.human(GENERAL, `${BOT} look`, {
      files: [
        { name: 'a b.txt', data: 'one' },
        { name: 'a b.txt', data: 'two' },
      ],
    }),
  );
  const out = await dc.download(inbox[0]?.files ?? [], 'task1');
  expect(out).toEqual([`${AGENT_FILES}/task1/a_b.txt`, `${AGENT_FILES}/task1/a_b_2.txt`]);
  expect(readFileSync(join(tmp, 'files', 'task1', 'a_b.txt'), 'utf8')).toBe('one');
  expect(readFileSync(join(tmp, 'files', 'task1', 'a_b_2.txt'), 'utf8')).toBe('two');
});

test('fetch says why it could not: too big, no link, a host that is not Discord', async () => {
  const big = await dc.fetchFile(
    { discord_attachment: 'https://cdn.discordapp.com/x/y.bin', name: 'y.bin', size: 200 * 1024 * 1024 },
    'f',
  );
  expect(big[0]).toBe('');
  expect(big[1]).toContain('MB limit');
  expect((await dc.fetchFile({}, 'f'))[1]).toContain('no link');
  const evil = await dc.fetchFile({ discord_attachment: 'https://evil.example/x', name: 'x', size: 1 }, 'f');
  expect(evil[0]).toBe('');
  expect(evil[1]).toContain("couldn't download");
  expect(existsSync(join(tmp, 'files', 'f', 'x'))).toBe(false);
});

test('upload sends files with the comment as the text, ten to a message', async () => {
  const paths = Array.from({ length: 12 }, (_, i) => file(`f${i}.txt`, `data${i}`));
  const ts = await dc.upload(`discord:${GENERAL}`, null, paths, 'The **files**');
  const sent = api.posted();
  expect(sent).toHaveLength(2);
  expect(sent[0]?.[1]['content']).toBe('The **files**');
  expect(sent[0]?.[2]?.map((f) => f.name)).toEqual(paths.slice(0, 10).map((p) => p.split('/').at(-1) ?? ''));
  expect(new TextDecoder().decode(sent[0]?.[2]?.[0]?.data)).toBe('data0');
  expect(sent[1]?.[1]['content']).toBe('');
  expect(sent[1]?.[2]).toHaveLength(2);
  expect(ts).toBe(String(api.in(GENERAL)[0]?.['id']));
  expect(changes.at(-1)?.[0]).toBe(`discord:${GENERAL}`);
});

test('upload into a thread goes to the thread; a long comment goes first as its own message', async () => {
  const root = api.human(GENERAL, `${BOT} x`);
  const tid = String((root.d as { id: string }).id);
  await dc.handlePacket(root);
  await dc.threadFor(`discord:${GENERAL}`, tid, 'x');
  api.calls = [];
  const first = await dc.upload(`discord:${GENERAL}`, tid, [file('r.csv', 'a,b')], 'word '.repeat(600));
  const sent = api.posted();
  expect(sent.map(([c]) => c)).toEqual([tid, tid, tid]); // the comment in two pieces, then the file
  for (const [, b] of sent) expect(String(b['content']).length).toBeLessThanOrEqual(2000);
  expect(sent[2]?.[2]?.[0]?.name).toBe('r.csv');
  expect(first).toBe(String(api.in(tid).find((m) => String(m['content']).startsWith('word'))?.['id']));
});

test('upload skips files over the limit and throws when nothing was taken', async () => {
  const big = file('big.bin', 'x');
  writeFileSync(big, Buffer.alloc(MAX_UPLOAD + 1));
  expect(await dc.upload(`discord:${GENERAL}`, null, [big], null)).toBeNull();
  expect(api.posted()).toEqual([]);
  expect(await dc.upload(`discord:${GENERAL}`, null, [big], 'with words')).not.toBeNull(); // the words still go
  api.lock(GENERAL);
  expect(await failure(dc.upload(`discord:${GENERAL}`, null, [file('ok.txt', 'ok')], 'x'))).toContain(
    'Missing Permissions',
  );
});

test('updateCaption changes the words of a message with files; findUpload finds the newest upload', async () => {
  const before = snowflake(1_700_000_000_000);
  const ts = (await dc.upload(`discord:${GENERAL}`, null, [file('v.mp4', 'video')], 'old')) ?? '';
  await dc.updateCaption(`discord:${GENERAL}`, ts, 'new **caption**');
  expect(api.in(GENERAL)[0]).toMatchObject({ content: 'new **caption**' });
  expect(api.in(GENERAL)[0]?.['attachments']).toHaveLength(1);
  await dc.post(`discord:${GENERAL}`, null, 'later words');
  expect(await dc.findUpload(`discord:${GENERAL}`, before)).toBe(ts);
  expect(await dc.findUpload(`discord:${GENERAL}`, 1_700_000_000_000)).toBe(ts); // an epoch time (ms) works too
  expect(await dc.findUpload(`discord:${GENERAL}`, ts)).toBeNull();
});

// --- history, transcript, replay -----------------------------------------------------------------------------------

test('transcript lines name who wrote what, skip the bot and download attachments', async () => {
  await dc.handlePacket(
    api.human(GENERAL, `${BOT} look <@${FRIEND.id}>`, { by: FRIEND, files: [{ name: 'n.txt', data: 'n' }] }),
  );
  await dc.post(`discord:${GENERAL}`, null, 'my words');
  const msgs = await dc.threadMessages(
    `discord:${GENERAL}`,
    String(api.in(GENERAL)[0]?.['id']),
    String(api.in(GENERAL)[0]?.['id']),
  );
  const [lines, files] = await dc.transcript(msgs, 'tr');
  expect(lines[0]).toMatch(/^\[.+\] Alex: .*look @Alex/);
  expect(lines[1]).toBe('    attached: n.txt');
  expect(lines).toHaveLength(2);
  expect(files).toEqual([`${AGENT_FILES}/tr/n.txt`]);
});

test('replay hands on the DM messages written since the bot last spoke, oldest first, once', async () => {
  const dm = dc.dmOwner();
  const raw = dm.slice(8);
  await dc.post(dm, null, 'my last words');
  api.human(raw, 'missed one');
  api.human(raw, 'missed two');
  await dc.replay(dm);
  await dc.replay(dm);
  expect(inbox.map((m) => m.text)).toEqual(['missed one', 'missed two']);
});

test('link and permalink point at the message in its server or DM', async () => {
  const ts = (await dc.post(`discord:${GENERAL}`, null, 'x')) ?? '';
  expect(dc.link(`discord:${GENERAL}`, ts)).toBe(`https://discord.com/channels/${GUILD_ID}/${GENERAL}/${ts}`);
  expect(dc.permalink(`discord:${GENERAL}`, ts)).toBe(dc.link(`discord:${GENERAL}`, ts));
  const dm = dc.dmOwner();
  expect(dc.link(dm, '55')).toBe(`https://discord.com/channels/@me/${dm.slice(8)}/55`);
  expect(dc.link('discord:1', '')).toBe('');
});

test('openDm opens a DM; one Discord refuses is an error that names the person', async () => {
  const id = await dc.openDm(`discord:${FRIEND.id}`);
  expect(id).toMatch(/^discord:\d+$/);
  expect(dc.isDm(id)).toBe(true);
  expect(api.of('POST', /users\/@me\/channels/)[0]?.[2]).toEqual({ recipient_id: FRIEND.id });
  api.fail('POST', /users\/@me\/channels/, apiError(403, 50007, 'Cannot send messages to this user'));
  expect(await failure(dc.openDm(`discord:${STRANGER.id}`))).toContain("can't message them");
});

test('the capabilities say what Discord is', () => {
  expect(dc.APP).toBe('Discord');
  expect([dc.HISTORY, dc.KNOWS_DELETIONS, dc.PUBLIC_BOT]).toEqual([true, true, true]);
  expect([dc.ACTS_AS_OWNER, dc.TOPICS, dc.OWN_ACCOUNT, dc.REPLIES_ONLY, dc.TRIGGER]).toEqual([
    false,
    false,
    false,
    false,
    false,
  ]);
});

test('formatting helpers', () => {
  expect(fmt.escapeMd('*a* _b_ [c](d)')).toBe('\\*a\\* \\_b\\_ \\[c\\]\\(d\\)');
  expect(fmt.truncate('x'.repeat(3000)).length).toBeLessThanOrEqual(2000);
  expect(fmt.note('a\nb')).toBe('-# a b');
  expect(fmt.tagged('<@111111111111111111> <@!222222222222222222> <@111111111111111111>')).toEqual([
    '111111111111111111',
    '222222222222222222',
  ]);
  expect(fmt.toDiscord('`__x__` and __y__')).toBe('`__x__` and **y**');
  expect(fmt.toDiscord('in <#discord:1400000000000000001> ask <@discord:1100000000000000001>')).toBe(
    'in <#1400000000000000001> ask <@1100000000000000001>',
  ); // the qualified ids of the core, as Discord reads them
});
