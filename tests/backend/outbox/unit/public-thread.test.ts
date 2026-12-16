// A note meant for the owner never reaches a place others read: "thread" in a turn someone other than the owner started is
// refused unless it says "public": true, wherever the owner follows the work privately; a colleague's private case, the team
// look and the digest never take "thread" at all.
import { bot, fresh, OWNER, ROUTE, slack } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { VACATION_DIGEST_VIA, VACATION_TEAM_VIA } from '@agentlab/core/vacation-rules';
import { useSlack } from '#backend/src/features/channels/index.ts';
import { outbox } from '#backend/src/features/outbox/index.ts';
import { ledger, machine, newTask, tasking, type Task } from '#backend/src/features/tasks/index.ts';
import { agentSends } from '#tests/backend/support/companion/helpers-tasks.ts';

const NOTE = 'Alex asks for access to the gifts page. Granting it is your decision, tell me what to grant.';

beforeEach(async () => {
  await fresh();
  useSlack(slack);
});
afterEach(() => {
  mock.restore();
});

function boxFor(t: Task): Task {
  t.preview = false;
  mkdirSync(join(outbox.outboxFolder(), t.outbox), { recursive: true });
  return t;
}

// The owner's own task in a channel thread; a colleague's follow-up started the running turn.
function ownersTaskInAChannel(): Task {
  const t = newTask('C_TECH', '300.1', 'T1', 'gifts', 'C_TECH-300.1', '300.1', null, ROUTE, {
    party: machine.partyOf(null),
  });
  machine.beginTurn(t, 'colleague', 'thread', 'U_ALEX');
  return boxFor(t);
}

// A colleague's case in its mode ('shared': answered in their thread; 'private': the owner reads it in their DM).
function colleaguesCase(mode: 'shared' | 'private'): Task {
  const t = newTask('C_TECH', '301.1', 'T1', 'gifts', 'C_TECH-301.1', '301.1', null, ROUTE, {
    party: machine.partyOf('U_ALEX'),
  });
  machine.openCase(t, 'own', { ch: 'D_OWNER', ts: '901.1' }, { ch: 'D_OWNER', ts: '900.1' }, mode);
  machine.beginTurn(t, 'colleague', 'thread', 'U_ALEX');
  return boxFor(t);
}

const last = (t: Task) => ledger.items(t).findLast((i) => i.kind === 'message');
const everythingSent = (): string => JSON.stringify(bot.messages);

test('the owner\'s task in a channel, a colleague\'s follow-up: a note for the owner through "thread" is refused and posts nothing', async () => {
  const t = ownersTaskInAChannel();
  await agentSends(t, [{ type: 'message', to: 'thread', text: NOTE }]);
  expect(last(t)?.state).toBe('refused');
  expect(last(t)?.note).toContain('add "public": true');
  expect(everythingSent()).not.toContain('Granting it is your decision');
});

test('the same turn with no "to" at all is refused too, since the owner\'s task defaults to "thread"', async () => {
  const t = ownersTaskInAChannel();
  await agentSends(t, [{ type: 'message', text: NOTE }]);
  expect(last(t)?.state).toBe('refused');
  expect(everythingSent()).not.toContain('Granting it is your decision');
});

test('the same turn: "owner" reaches the owner\'s private chat, and "public": true posts only what the agent marks public', async () => {
  const t = ownersTaskInAChannel();
  await agentSends(t, [
    { type: 'message', to: 'owner', text: NOTE },
    { type: 'message', to: 'thread', public: true, text: 'I am checking this.' },
  ]);
  expect(
    ledger
      .items(t)
      .filter((i) => i.kind === 'message')
      .map((i) => i.state),
  ).toEqual(['sent', 'sent']);
  const inChannel = bot.messages.filter((m) => m['channel'] === 'C_TECH').map((m) => JSON.stringify(m));
  expect(inChannel.some((m) => m.includes('I am checking this.'))).toBe(true);
  expect(inChannel.some((m) => m.includes('Granting it is your decision'))).toBe(false);
  const privately = bot.messages.filter((m) => JSON.stringify(m).includes('Granting it is your decision'));
  expect(privately.map((m) => m['channel'])).toEqual(['D_OWNER']);
});

test('a colleague\'s shared case: "thread" is their thread, so a note for the owner through it is refused', async () => {
  const t = colleaguesCase('shared');
  await agentSends(t, [{ type: 'message', to: 'thread', text: NOTE }]);
  expect(last(t)?.state).toBe('refused');
  expect(last(t)?.note).toContain('add "public": true');
  expect(everythingSent()).not.toContain('Granting it is your decision');
});

test('a colleague\'s private case: "thread" is refused outright, flag or not, and the owner\'s note goes to the owner', async () => {
  const t = colleaguesCase('private');
  await agentSends(t, [
    { type: 'message', to: 'thread', text: NOTE },
    { type: 'message', to: 'thread', public: true, text: NOTE },
  ]);
  expect(
    ledger
      .items(t)
      .filter((i) => i.kind === 'message')
      .map((i) => i.state),
  ).toEqual(['refused', 'refused']);
  expect(last(t)?.note).toContain("'s thread here: write their name");
  expect(everythingSent()).not.toContain('Granting it is your decision');
  await agentSends(t, [{ type: 'message', to: 'owner', text: NOTE }]);
  expect(last(t)?.state).toBe('sent');
  expect(bot.messages.filter((m) => m['channel'] === 'C_TECH')).toEqual([]);
});

test('the team look takes no "thread": its messages go to the teammates it was given or the digest, nothing else', async () => {
  const t = boxFor(
    newTask('D_OWNER', '302.1', 'T1', 'team look', 'D_OWNER-302.1', '302.1', null, ROUTE, {
      party: machine.partyOf(null),
      audit: tasking.audit(OWNER, VACATION_TEAM_VIA),
    }),
  );
  machine.beginTurn(t, 'system', 'thread');
  await agentSends(t, [{ type: 'message', to: 'thread', public: true, text: NOTE }]);
  expect(last(t)?.state).toBe('refused');
  expect(last(t)?.note).toContain('"to" is one of the team');
  expect(everythingSent()).not.toContain('Granting it is your decision');
});

test('the turn that writes the digest takes no "thread": its one message is the digest', async () => {
  const t = boxFor(
    newTask('D_OWNER', '303.1', 'T1', 'digest', 'D_OWNER-303.1', '303.1', null, ROUTE, {
      party: machine.partyOf(null),
      audit: tasking.audit(OWNER, VACATION_DIGEST_VIA),
    }),
  );
  machine.beginTurn(t, 'system', 'thread');
  await agentSends(t, [{ type: 'message', to: 'thread', public: true, text: NOTE }]);
  expect(last(t)?.state).toBe('refused');
  expect(last(t)?.note).toContain('"to" is "digest" here');
  expect(everythingSent()).not.toContain('Granting it is your decision');
});
