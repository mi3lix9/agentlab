// The agent's outbox folder: a new task's name holds no phone number or id (a short stable hash of its conversation), and a
// task already open keeps the folder it was told, whatever it was named then: the outbox tick and the follow-up read the
// stored one.
import { bot, fresh, slack, t3Quiet } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { useSlack } from '#backend/src/features/channels/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { ledger, outboxFolderFor, tasking as tasks } from '#backend/src/features/tasks/index.ts';
import { agentSends, aTask } from '#tests/backend/support/companion/helpers-tasks.ts';

const PERSON = '491700000002@s.whatsapp.net';
const GROUP = '120363000000000001@g.us';

beforeEach(async () => {
  await fresh();
  useSlack(slack);
  spyOn(bot.conversations, 'history').mockResolvedValue({ ok: true, messages: [] });
  t3Quiet();
});
afterEach(() => {
  mock.restore();
});

test('a new task folder is a short hash of its conversation: no number, no id, stable, one per thread', () => {
  for (const channel of [PERSON, GROUP, 'C0123ABCD']) {
    const folder = outboxFolderFor(channel, '51');
    expect(folder).toMatch(/^t-[0-9a-f]{12}$/);
    expect(folder).not.toContain(channel.split('@')[0] ?? channel);
    expect(outboxFolderFor(channel, '51')).toBe(folder); // the same conversation, the same folder
    expect(outboxFolderFor(channel, '52')).not.toBe(folder); // another thread, another folder
  }
  expect(outboxFolderFor(PERSON, '51')).not.toBe(outboxFolderFor(GROUP, '51'));
});

test('a task open with an old-style folder and a new one both deliver and are told their own folder', async () => {
  const sent: string[] = [];
  spyOn(t3, 'send').mockImplementation((_tid, msg) => {
    sent.push(msg);
    return Promise.resolve({ ok: true });
  });
  const folders = [`${PERSON}-51`, outboxFolderFor(PERSON, '52')];
  for (const outbox of folders) {
    const task = aTask({ running: true, extra: { outbox } });
    await agentSends(task, [{ type: 'message', to: 'thread', text: `hello from ${outbox}` }]);
    expect(ledger.items(task).at(-1)?.text).toBe(`hello from ${outbox}`); // the tick read the folder it was told
  }
  for (const [i, outbox] of folders.entries()) {
    await tasks.followUp(aTask({ running: false, extra: { outbox } }), 'and the date', null, `9.${5 + i}`, 'thread');
  }
  expect(sent[0]).toContain(`/outbox/${PERSON}-51/send.json`);
  expect(sent[1]).toContain(`/outbox/${outboxFolderFor(PERSON, '52')}/send.json`);
  expect(sent[1]).not.toContain('4917');
});
