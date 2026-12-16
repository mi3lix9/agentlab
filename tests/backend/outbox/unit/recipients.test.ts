// Who a message goes to: a name that matches two people, a mention's id, an email address, and what the receipt says
// about who can see it.
import { bot, fresh, got, ROUTE, slack } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { lookupKey, type LookupCall } from '@agentlab/core/channels';
import { logger } from '@agentlab/platform/log';
import { useSlack } from '#backend/src/features/channels/index.ts';
import { answers } from '#backend/src/features/channels/utils/lookups.ts';
import { gate, outbox } from '#backend/src/features/outbox/index.ts';
import { briefs } from '#backend/src/features/briefs/index.ts';
import { ledger, machine, newTask, type Json, type Task } from '#backend/src/features/tasks/index.ts';
import { agentSends, receipts } from '#tests/backend/support/companion/helpers-tasks.ts';

const OMAR_ADMIN = {
  id: 'U0OMAR001',
  name: 'omar.hejazi',
  real_name: 'Omar Hejazi',
  profile: { display_name: 'Omar Hejazi', title: 'Head of Ops', email: 'omar.hejazi@acme.test' },
};
const OMAR_INTERN = {
  id: 'U0OMAR002',
  name: 'omar',
  real_name: 'Omar Hejazi',
  profile: { display_name: 'Omar Hejazi', title: 'Intern', email: 'omar@acme.test' },
};

function s() {
  return got(slack, 'Slack');
}

beforeEach(async () => {
  await fresh();
  useSlack(slack);
  spyOn(bot.users, 'list').mockResolvedValue({ ok: true, members: [OMAR_ADMIN, OMAR_INTERN] });
  await s().refreshPeople();
});
afterEach(() => {
  mock.restore();
});

// The owner's own task in their DM thread: nothing waits for a preview.
function dmTask(): Task {
  const t = newTask('D_OWNER', '700.1', 'T1', 'access', 'D_OWNER-700.1', '700.1', null, ROUTE, {
    party: machine.partyOf(null),
  });
  machine.beginTurn(t, 'owner', 'thread');
  t.preview = false;
  mkdirSync(join(outbox.outboxFolder(), t.outbox), { recursive: true });
  return t;
}

const last = (t: Task) => ledger.items(t).at(-1);
// The DMs the bot opened to people (not its notes in the owner's own chat).
const toDms = (): string[] => bot.messages.map((m) => String(m['channel'])).filter((c) => c !== 'D_OWNER');

test('a name two people have is refused with each one named by id, handle and title, and never an email', async () => {
  const t = dmTask();
  await agentSends(t, [{ type: 'message', to: 'Omar Hejazi', text: 'Your access is ready' }]);
  const note = last(t)?.note ?? '';
  expect(last(t)?.state).toBe('refused');
  expect(note).toContain('"Omar Hejazi" matches 2 people');
  expect(note).toContain('Omar Hejazi (U0OMAR001, @omar.hejazi, Head of Ops)');
  expect(note).toContain('Omar Hejazi (U0OMAR002, @omar, Intern)');
  expect(note).toContain('Write the id of the one you mean');
  expect(note).not.toContain('acme.test');
  expect(toDms()).toEqual([]);
});

test('of two people one name matches, the one this task is about gets the message', async () => {
  const t = dmTask();
  bot.say('D_OWNER', '700.1', '700.2', 'U_OWNER', 'Omar asked for access: <@U0OMAR002> needs the staging login');
  await agentSends(t, [{ type: 'message', to: 'Omar Hejazi', text: 'Your access is ready' }]);
  expect(last(t)?.state).toBe('sent');
  expect(toDms()).toEqual(['D_U0OMAR002']);
});

test('the person who wrote in the thread is the one meant, though the owner never is', async () => {
  const t = dmTask();
  bot.say('D_OWNER', '700.1', '700.2', 'U0OMAR001', 'Can I get access?');
  await agentSends(t, [{ type: 'message', to: 'omar hejazi', text: 'Done' }]);
  expect(toDms()).toEqual(['D_U0OMAR001']);
});

test('two people the task is about are still told apart by id, not guessed', async () => {
  const t = dmTask();
  bot.say('D_OWNER', '700.1', '700.2', 'U0OMAR001', 'hi');
  bot.say('D_OWNER', '700.1', '700.3', 'U_OWNER', 'and <@U0OMAR002> too');
  await agentSends(t, [{ type: 'message', to: 'Omar Hejazi', text: 'Done' }]);
  expect(last(t)?.state).toBe('refused');
  expect(last(t)?.note).toContain('U0OMAR001');
  expect(last(t)?.note).toContain('U0OMAR002');
  await agentSends(t, [{ type: 'message', to: 'U0OMAR002', text: 'Done' }]);
  expect(toDms()).toEqual(['D_U0OMAR002']);
});

test('an id or a mention as "to" reaches exactly that person', async () => {
  const t = dmTask();
  await agentSends(t, [
    { type: 'message', to: 'U0OMAR001', text: 'one' },
    { type: 'message', to: '<@U0OMAR002>', text: 'two' },
  ]);
  expect(toDms()).toEqual(['D_U0OMAR001', 'D_U0OMAR002']);
});

test('an email address is looked up in Slack, once for the same address, and never echoed back', async () => {
  const t = dmTask();
  const lookup = spyOn(bot.users, 'lookupByEmail');
  await agentSends(t, [{ type: 'message', to: 'ali@example.test', text: 'Hi Ali' }]);
  await agentSends(t, [{ type: 'message', to: 'Ali@Example.test', text: 'Again' }]);
  expect(toDms()).toEqual(['D_U_ALI', 'D_U_ALI']);
  expect(lookup).toHaveBeenCalledTimes(1);
  await agentSends(t, [{ type: 'message', to: 'nobody@example.test', text: 'Hi' }]);
  expect(last(t)?.state).toBe('refused');
  expect(last(t)?.note).toContain('Nobody in Slack has that email');
  expect(last(t)?.note).not.toContain('nobody@example.test');
});

test('without the email scope Slack says so, and the agent is told to use a name or id', async () => {
  const t = dmTask();
  spyOn(bot.users, 'lookupByEmail').mockRejectedValue(
    Object.assign(new Error('x'), { data: { error: 'missing_scope' } }),
  );
  await agentSends(t, [{ type: 'message', to: 'ali@example.test', text: 'Hi' }]);
  expect(last(t)?.state).toBe('refused');
  expect(last(t)?.note).toContain('users:read.email');
  expect(last(t)?.note).toContain('use their name or id');
  expect(last(t)?.note).not.toContain('ali@example.test');
});

test('other apps say plainly that they do not look people up by email', async () => {
  const { TelegramTransport } = await import('@agentlab/platform/chat/telegram/transport');
  const { WhatsappTransport } = await import('@agentlab/platform/chat/whatsapp/transport');
  const { DiscordTransport } = await import('@agentlab/platform/chat/discord/transport');
  for (const app of [TelegramTransport, WhatsappTransport, DiscordTransport]) {
    const [id, why] = await app.prototype.userByEmail.call({ ctx: { name: 'Leafy' }, findUser: () => [] }, 'a@b.test');
    expect(id).toBeNull();
    expect(why).toContain('email');
    expect(why).toContain('does not look people up by email');
  }
});

test('only "owner" is said to be private, "thread" to be read by everyone who reads that thread, in the tool help and in the prompt', () => {
  for (const said of [gate.TO_HELP, briefs.sending('/box', 'Sam', ['"thread": this thread'])]) {
    expect(said).toContain('"owner"');
    expect(said).toContain('never reaches anyone else');
    expect(said).not.toContain('"thread" and "owner" post only to');
    expect(said).toContain('everyone who reads');
    expect(said).toContain('name, id');
  }
  expect(briefs.sending('/box', 'Sam', [])).toContain('"@Omar Hejazi (U087YF7QHKR)"');
  expect(briefs.sending('/box', 'Sam', [])).toContain('"reached" says who can see');
});

const reached = (box: string): string[] => (receipts(box) as Json[]).map((r) => String(r['reached']));

test('a receipt says who can see a sent message: the thread with the owner, or the person by DM', async () => {
  const t = dmTask();
  const box = await agentSends(t, [{ type: 'message', to: 'thread', text: 'Told you here' }]);
  expect(reached(box)).toEqual(['Posted in your thread with the owner; nobody else got it']);
  await agentSends(t, [{ type: 'message', to: 'U0OMAR001', text: 'Hi Omar' }]);
  expect(reached(box)).toEqual([
    'Posted in your thread with the owner; nobody else got it',
    'Sent to Omar Hejazi by DM',
  ]);
  await agentSends(t, [{ type: 'message', to: 'owner', text: 'FYI' }]);
  expect(reached(box).at(-1)).toBe('Sent to the owner in their own chat with you; nobody else got it');
});

test('a refused message has no "reached": the agent cannot claim anyone got it', async () => {
  const t = dmTask();
  const box = await agentSends(t, [{ type: 'message', to: 'Omar Hejazi', text: 'Hi' }]);
  const row = (receipts(box) as Json[])[0] ?? {};
  expect(row['state']).toBe('refused');
  expect(row['reached']).toBeUndefined();
});

test('what the agent reads keeps the id of a mention, and what people read keeps only the name', async () => {
  expect(s().ask('<@U0OMAR001> needs the staging login')).toBe('@Omar Hejazi (U0OMAR001) needs the staging login');
  expect(s().readable('<@U0OMAR001> needs the staging login')).toBe('@Omar Hejazi needs the staging login');
  const [lines] = await s().transcript([
    s().threadMessage({ ts: '1.0', user: 'U0OMAR002', text: 'ping <@U0OMAR001>' }),
  ]);
  expect(lines.join('\n')).toContain('Omar Hejazi: ping @Omar Hejazi (U0OMAR001)');
});

test('the service answers a name with the people to prefer that the companion sent along', () => {
  const log = logger('recipients-test', () => {});
  const call: LookupCall = ['findUser', 'Omar Hejazi', 'U0OMAR002'];
  expect(answers(s(), [call], log)).toEqual([[lookupKey(call), ['U0OMAR002', '']]]);
  const plain: LookupCall = ['findUser', 'Omar Hejazi'];
  expect(answers(s(), [plain], log)[0]?.[1]).toEqual([null, expect.stringContaining('matches 2 people')]);
});

test('writing the mention as the agent read it tags that person, whatever the name', () => {
  expect(s().tagNames('hi @Omar Hejazi (U0OMAR002), and `@Omar Hejazi (U0OMAR001)` stays')).toBe(
    'hi <@U0OMAR002>, and `@Omar Hejazi (U0OMAR001)` stays',
  );
});
