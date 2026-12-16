import { OWNER, bot, fresh, receive, setSettings, slack, user } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import type { briefs } from '#backend/src/features/briefs/index.ts';
import { useSlack } from '#backend/src/features/channels/index.ts';
import * as requests from '#backend/src/features/cases/utils/requests.ts';
import { routing } from '#backend/src/features/companions/index.ts';
import {
  state,
  tasking as tasks,
  type Json,
  type Task,
  type ThreadMessage,
} from '#backend/src/features/tasks/index.ts';
import * as time from '@agentlab/platform/io/time';
import { withoutMention } from '@agentlab/platform/chat/text';
import { knowPeople } from '#tests/backend/support/companion/helpers-routing.ts';

type Call = (string | null | [briefs.Elsewhere, ThreadMessage[]])[];
let started: Call[] = [];

afterEach(() => {
  mock.restore();
});

beforeEach(async () => {
  await fresh();
  useSlack(slack);
  await knowPeople();
  requests.known.clear();
  started = []; // the fake's conversations.info says it is a member everywhere, as Python's did
  spyOn(requests, 'ownerTagged').mockImplementation((ev: Json) => {
    started.push(['errand', String(ev['ts'])]);
    return Promise.resolve();
  });
  spyOn(tasks, 'start').mockImplementation((_ch, _tts, ts, _text, elsewhere, guest) => {
    started.push(['task', ts, elsewhere ?? null, ...(guest ? [guest] : [])]);
    return Promise.resolve();
  });
  spyOn(tasks, 'followUp').mockImplementation((_task, _text, _files, ts, _place, by) => {
    started.push(['follow', ts, by ?? null]);
    return Promise.resolve();
  });
});

function tag(ts: string, text: string, who: string = OWNER, channel = 'C1', thread: string | null = '100.1'): Json {
  return { channel, ...(thread ? { thread_ts: thread } : {}), ts, user: who, text };
}

const route = (m: Parameters<typeof routing.route>[0]) => routing.route(m);

test("a bare tag under someone else's message is an errand", async () => {
  await receive(route, tag('101.1', '<@BCOMPANION>'), true);
  expect(started).toEqual([['errand', '101.1']]);
});

test('a tag with instructions is a task in that thread', async () => {
  await receive(route, tag('102.1', '<@BCOMPANION> fix the duplicate rewards'), true);
  expect(started).toEqual([['task', '102.1', null]]);
});

test('each message is handled once', async () => {
  await receive(route, tag('103.1', '<@BCOMPANION>'), true);
  await receive(route, tag('103.1', '<@BCOMPANION>'), true);
  expect(started).toHaveLength(1);
});

test('a colleague tagging the owner is ignored in restricted mode', async () => {
  await receive(route, { channel: 'C1', ts: '104.1', user: 'U_ALEX', text: `<@${OWNER}> send the invoices?` }, false);
  expect(started).toEqual([]);
  expect(requests.pending()).toEqual({});
});

test('anyone else addressing the companion gets one refusal', async () => {
  await receive(route, tag('105.1', '<@BCOMPANION> hi', 'U_ALEX', 'C1', null), true);
  await receive(route, tag('105.2', '<@BCOMPANION> hello?', 'U_ALEX', 'C1', '105.1'), true);
  expect(started).toEqual([]);
  expect(bot.messages).toHaveLength(1);
  expect(String(bot.messages[0]?.['text'])).toContain('I only take tasks from');
});

test('a DM to the companion starts a task', async () => {
  await receive(route, { channel: 'D_OWNER', ts: '106.1', user: OWNER, text: 'check the queue' }, false);
  expect(started).toEqual([['task', '106.1', null]]);
});

test("a tag in a channel the companion isn't in waits for the invite, and starts on the next look once invited", async () => {
  let member = false;
  spyOn(bot.conversations, 'info').mockImplementation(() =>
    Promise.resolve({ ok: true, channel: { name: 'nine', is_member: member } }),
  );
  await receive(route, { channel: 'C9', ts: '107.1', user: OWNER, text: '<@BCOMPANION> look at this' }, true);
  expect(started).toEqual([]);
  expect(Object.keys(state.awaiting_invite ?? {})).toContain('107.1');
  await requests.inviteTick();
  expect(started).toEqual([]);
  member = true; // the owner invites it; the channel list it read at start still says otherwise
  state._invite_check = 0;
  await requests.inviteTick();
  await Bun.sleep(0);
  expect(started).toEqual([['task', '107.1', null]]);
  expect(state.awaiting_invite).toEqual({});
});

function inTheirDm(ts: string, text: string): Json {
  return { channel: 'D_ALEX', channel_type: 'im', ts, user: OWNER, text };
}

const THEIRS: Json[] = [{ user: 'U_ALEX', ts: '108.9', text: 'I cannot log in' }];

test('a bare tag in their DM is an errand', async () => {
  await receive(route, inTheirDm('108.1', '<@BCOMPANION>'), true);
  expect(started).toEqual([['errand', '108.1']]);
});

test("a tag with instructions in their DM is a task in the owner's companion DM", async () => {
  spyOn(user.conversations, 'history').mockImplementation(() =>
    Promise.resolve({
      ok: true,
      messages: [{ user: OWNER, ts: '109.1', text: '<@BCOMPANION> check his login' }, ...THEIRS],
    }),
  );
  spyOn(user.conversations, 'info').mockImplementation(() =>
    Promise.resolve({ ok: true, channel: { is_im: true, user: 'U_ALEX' } }),
  );
  await receive(route, inTheirDm('109.1', '<@BCOMPANION> check his login'), true);
  expect(started).toHaveLength(1);
  const [kind, head, elsewhere] = started[0] ?? [];
  expect(kind).toBe('task');
  expect(bot.messages[0]?.channel).toBe('D_OWNER');
  expect(head).toBe('1.0');
  const [where, msgs] = elsewhere as [briefs.Elsewhere, ThreadMessage[]];
  expect(where).toEqual({ whose: null, kind: 'dm', name: 'Alex' });
  expect(msgs.map((m) => m.ts)).toEqual(['108.9', '109.1']);
});

test('someone given access can tag it with work', async () => {
  setSettings({ access: ['U_ALEX'] });
  await receive(route, tag('120.1', '<@BCOMPANION> make the logo bigger', 'U_ALEX', 'C1', null), true);
  expect(started).toEqual([['task', '120.1', null, 'U_ALEX']]);
});

test('their follow-ups reach their task', async () => {
  setSettings({ access: ['U_ALEX'] });
  state.tasks['C1:121.1'] = { channel: 'C1', thread_ts: '121.1' } as Task;
  await receive(route, tag('121.2', '<@BCOMPANION> also on mobile', 'U_ALEX', 'C1', '121.1'), true);
  expect(started).toEqual([['follow', '121.2', 'U_ALEX']]);
});

test('access is off in dry run', async () => {
  setSettings({ access: ['U_ALEX'], mode: 'owner' });
  await receive(route, tag('122.1', '<@BCOMPANION> hi', 'U_ALEX', 'C1', null), true);
  expect(started).toEqual([]);
  expect(String(bot.messages[0]?.['text'])).toContain('I only take tasks from');
});

test('someone given access can DM it', async () => {
  setSettings({ access: ['U_ALEX'] });
  spyOn(requests, 'ownDm').mockResolvedValue(true);
  await receive(route, { channel: 'D_ALEXBOT', ts: '123.1', user: 'U_ALEX', text: 'resize the logo' }, false);
  expect(started).toEqual([['task', '123.1', null, 'U_ALEX']]);
});

test('a colleague tagging it in their DM with the owner works in their own DM', async () => {
  setSettings({ access: ['U_ALEX'] });
  spyOn(requests, 'ownDm').mockResolvedValue(false);
  const asked = {
    channel: 'D_ALEX',
    channel_type: 'im',
    ts: '124.1',
    user: 'U_ALEX',
    text: '<@BCOMPANION> handle it',
  };
  spyOn(user.conversations, 'history').mockImplementation(() =>
    Promise.resolve({ ok: true, messages: [asked, ...THEIRS] }),
  );
  spyOn(user.conversations, 'info').mockImplementation(() =>
    Promise.resolve({ ok: true, channel: { is_im: true, user: 'U_ALEX' } }),
  );
  await receive(route, asked, true);
  expect(started).toHaveLength(1);
  const [kind, , elsewhere, guest] = started[0] ?? [];
  expect([kind, guest]).toEqual(['task', 'U_ALEX']);
  expect(String(bot.messages[0]?.['text'])).toContain('From your DM with');
  const [where, msgs] = elsewhere as [briefs.Elsewhere, ThreadMessage[]];
  expect(where).toMatchObject({ whose: 'Alex', kind: 'dm' });
  expect(msgs.map((m) => m.ts)).toEqual(['108.9', '124.1']);
});

test('only a leading mention of the companion is dropped from an ask', () => {
  const me = new Set(['U0BOT', 'U0OWNER']);
  expect(withoutMention('<@U0BOT> send the invoice', me)).toBe('send the invoice');
  expect(withoutMention('Send it to <@U0ALI>', me)).toBe('Send it to <@U0ALI>');
  expect(withoutMention('<@U0ALI> needs the invoice', me)).toBe('<@U0ALI> needs the invoice');
});

test("a colleague's DM to the companion is its own without im:read", async () => {
  spyOn(bot.conversations, 'history').mockImplementation((kw: Json) => {
    if (kw['channel'] !== 'D_THEIRS') {
      const gone = Object.assign(new Error('An API error occurred: channel_not_found'), {
        data: { ok: false, error: 'channel_not_found' },
      });
      return Promise.reject(gone);
    }
    return Promise.resolve({ ok: true, messages: [] });
  });
  expect(await requests.ownDm('D_THEIRS')).toBe(true);
  expect(await requests.ownDm('D_OWNER_WITH_SOMEONE')).toBe(false);
});

test("a Slack hiccup while checking a colleague's DM is tried again, never taken as someone else's DM", async () => {
  spyOn(time, 'pause').mockResolvedValue(undefined);
  let calls = 0;
  spyOn(bot.conversations, 'history').mockImplementation(() => {
    calls++;
    if (calls < 3) return Promise.reject(new Error('A request error occurred: internal error'));
    return Promise.resolve({ ok: true, messages: [] });
  });
  expect(await requests.ownDm('D_THEIRS')).toBe(true);
  expect(calls).toBe(3);
  // a check that keeps failing gives up as not its own, and isn't remembered
  calls = -10;
  expect(await requests.ownDm('D_OTHER')).toBe(false);
  expect(requests.known.has('D_OTHER')).toBe(false);
});
