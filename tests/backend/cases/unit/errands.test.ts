import { OWNER, bot, click, fresh, setSettings } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { chat } from '#backend/src/features/channels/index.ts';
import { COMP } from '#tests/backend/support/companion/env.ts';
import * as errands from '#backend/src/features/cases/utils/errands.ts';
import { publish } from '#backend/src/features/companions/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { gate } from '#backend/src/features/outbox/index.ts';
import { keyOf, ledger, schema, settled, type Json } from '#backend/src/features/tasks/index.ts';
import { agentSends, errand, receipts, toAlex } from '#tests/backend/support/companion/helpers-decisions.ts';

const decisionsTable = schema.decisions;

beforeEach(async () => {
  mock.restore();
  await fresh();
});

afterEach(() => {
  errands.creds.clear();
});

function toAlexDm(): Json[] {
  return bot.messages.filter((m) => m.channel === 'D_U_ALEX');
}

const ASK = { type: 'approval', action: 'Give Alex access', details: 'x', reply: 'Done' };

test('an approval request shows the files and waits', async () => {
  const { task, box } = await errand();
  await agentSends(task, [{ ...ASK, files: ['inv.pdf'] }]);
  expect(bot.actions()).toContainEqual(['errand_approve', 'errand_reject']);
  expect(bot.uploads).toHaveLength(1);
  expect(existsSync(join(box, 'send.json'))).toBe(false);
  expect(task.phase).toBe('waiting_owner');
  expect(publish.card('k', task).waiting).toBe('approval');
});

test('only the owner can approve', async () => {
  const { task, followed } = await errand();
  await agentSends(task, [ASK]);
  const a = ledger.items(task).at(0);
  await click('errand_approve', 'U_SOMEONE');
  expect(a?.state).toBe('awaiting_owner');
  expect(followed).toEqual([]);
  await click('errand_approve');
  expect(a?.state).toBe('approved');
  expect(followed[0]).toStartWith('APPROVED');
  const reply = ledger.items(task).at(-1); // the approval's reply: approved, sent once the agent's turn completes
  expect([reply?.kind, reply?.to, reply?.state, reply?.after]).toEqual(['message', 'requester', 'approved', 'turn']);
});

test('an approved reply goes once the turn completes and not if it fails', async () => {
  const { task } = await errand();
  await agentSends(task, [{ ...ASK, reply: 'You have access.' }]);
  await click('errand_approve');
  expect(toAlexDm()).toEqual([]);
  await errands.afterTurn(task, true);
  expect(toAlexDm().some((m) => JSON.stringify(m).includes('You have access.'))).toBe(true);
  expect(ledger.items(task).at(-1)?.state).toBe('sent');
  await agentSends(task, [{ ...ASK, action: 'Remove the old login', reply: 'Removed it.' }]);
  await click('errand_approve');
  await errands.afterTurn(task, false);
  expect(ledger.items(task).at(-1)?.state).toBe('failed');
  expect(JSON.stringify(toAlexDm())).not.toContain('Removed it.');
});

test('a reply waits for send then goes to whoever asked', async () => {
  const { task } = await errand();
  await agentSends(task, [toAlex('Here you go', { files: ['inv.pdf'] })]);
  expect(bot.actions()).toContainEqual(['reply_send', 'reply_skip']);
  expect(toAlexDm()).toEqual([]);
  expect(publish.card('k', task).waiting).toBe('send');
  await click('reply_send');
  expect(toAlexDm().length).toBeGreaterThan(0);
  expect(ledger.items(task).at(-1)?.state).toBe('sent');
  expect(task.phase).toBe('working');
});

test('two replies wait side by side and each is decided alone', async () => {
  const { task } = await errand();
  await agentSends(task, [toAlex('Old instructions')]);
  await agentSends(task, [toAlex('New instructions')]);
  await click('reply_skip', OWNER, 0);
  await click('reply_send', OWNER, 1);
  expect(ledger.items(task).map((i) => i.state)).toEqual(['rejected', 'sent']);
  expect(bot.text()).toContain('New instructions');
});

test('a failed delivery is failed with why', async () => {
  const { task } = await errand();
  await agentSends(task, [toAlex('Here you go')]);
  const original = bot.chat.postMessage;
  bot.chat.postMessage = async (kw) => {
    if (kw.channel === 'D_U_ALEX') throw new Error('unavailable');
    return original(kw);
  };
  try {
    await click('reply_send');
  } finally {
    bot.chat.postMessage = original;
  }
  const it = ledger.items(task).at(0);
  expect([it?.state, it?.note]).toEqual(['failed', "couldn't reach Alex"]);
  expect(bot.text()).toContain("couldn't reach Alex"); // the owner is told
});

test('a temporary login is never shown and goes privately', async () => {
  const { task, box } = await errand();
  const temp = randomBytes(6).toString('hex'); // not a literal, so secret scanners stay quiet
  await agentSends(task, [{ type: 'credential', service: 'ExampleApp', username: 'alex', password: temp }]);
  expect(readdirSync(box).some((n) => n.startsWith('send'))).toBe(false); // the file with the password is gone
  expect(bot.actions()).toContainEqual(['cred_send', 'cred_skip']);
  expect(bot.text()).not.toContain(temp);
  expect(JSON.stringify(ledger.items(task))).not.toContain(temp);
  expect(JSON.stringify(receipts(box))).not.toContain(temp);
  await click('cred_send');
  const sent = toAlexDm();
  expect(sent.length).toBeGreaterThan(0);
  expect(JSON.stringify(sent)).toContain(temp);
  expect(ledger.items(task).at(-1)?.state).toBe('sent');
});

test('a login after a restart is lost not sent', async () => {
  const { task } = await errand();
  await agentSends(task, [{ type: 'credential', service: 'ExampleApp', username: 'alex', password: 'x'.repeat(12) }]);
  errands.creds.clear(); // the companion restarted
  await click('cred_send');
  expect(ledger.items(task).at(-1)?.state).toBe('lost');
  expect(toAlexDm()).toEqual([]);
});

test('files outside the allowed types are held back', async () => {
  const { box } = await errand();
  writeFileSync(join(box, 'run.sh'), 'echo hi');
  const [ok, refused] = gate.files(box, ['inv.pdf', 'run.sh', 'missing.pdf', '../../etc/passwd']);
  expect(ok.map((p) => basename(p))).toEqual(['inv.pdf']);
  expect(refused).toHaveLength(3);
});

test('in dry run a reply is shown and never sent', async () => {
  const { task } = await errand();
  setSettings({ mode: 'owner' });
  await agentSends(task, [toAlex('Here you go')]);
  expect(ledger.items(task).at(-1)?.state).toBe('dry_run');
  expect(bot.text()).toContain('Would send to');
  expect(toAlexDm()).toEqual([]);
});

test('a card that keeps its buttons is not silent', async () => {
  const { task, followed } = await errand();
  await agentSends(task, [ASK]);
  spyOn(chat, 'update').mockResolvedValue(false); // the app refuses the edit: it returns false
  await click('errand_approve');
  await settled();
  expect(followed.length).toBeGreaterThan(0); // the decision itself still goes through
  expect(
    bot.messages.some((m) => JSON.stringify(m).includes("Couldn't update the card") && m.channel === 'D_OWNER'),
  ).toBe(true);
});

test('Stop says stopped only once T3 shows the chat settled, never on T3 taking the stop alone', async () => {
  const said = () => bot.messages.map((m) => JSON.stringify(m)).join('\n');
  const { task } = await errand();
  spyOn(t3, 'stop').mockResolvedValue({ ok: true });
  const settles = spyOn(t3, 'settles').mockResolvedValue(false);
  await errands.stop(task, 'k');
  expect(said()).toContain('T3 took the stop, but still shows it running');
  expect(said()).not.toContain('Nothing more will be done');
  settles.mockResolvedValue(true);
  await errands.stop(task, 'k');
  expect(said()).toContain('Stopped. Nothing more will be done or sent.');
  expect(settles).toHaveBeenCalledWith(task.thread);
});

test('the beat publishes what waits on the owner for the hub', async () => {
  const { task } = await errand();
  await agentSends(task, [ASK]);
  await publish.now();
  const rows = COMP.db.select().from(decisionsTable).all();
  expect(rows.map((r) => [r.kind, r.state, r.taskId])).toEqual([['approval', 'waiting', keyOf(task)]]);
});
