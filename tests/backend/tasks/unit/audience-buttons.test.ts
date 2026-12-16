// A card whose buttons could not be taken off tells the owner where they decide: that line is the owner's alone, so it goes
// to their own chat, and where the card sits in a place others read, nothing is posted there.
import { bot, fresh, ROUTE, slack } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { chat, useSlack } from '#backend/src/features/channels/index.ts';
import { machine, newTask, type Item } from '#backend/src/features/tasks/index.ts';
import { updateCard } from '#backend/src/features/tasks/utils/buttons.ts';

beforeEach(async () => {
  await fresh();
  useSlack(slack);
  spyOn(chat, 'update').mockResolvedValue(false); // the chat app refuses the edit
});
afterEach(() => {
  mock.restore();
});

const aTask = () => {
  const t = newTask('D_OWNER', '5.1', 'T1', 'card', 'card-box', '5.1', null, ROUTE, { party: machine.partyOf(null) });
  machine.beginTurn(t, 'owner', 'thread');
  return t;
};
const cardAt = (ch: string): Item => ({ card: { ch, ts: '9.9' }, md: null }) as never;

test("the note about a card in the owner's chat is posted there", async () => {
  expect(await updateCard(aTask(), cardAt('D_OWNER'), '9.9', 'Changed', 'Changed by you')).toBe(false);
  expect(bot.messages.map((m) => m['channel'])).toEqual(['D_OWNER']);
});

test('the note about a card that sits where others read is refused, and the owner is not told in that channel', async () => {
  await updateCard(aTask(), cardAt('C_TECH'), '9.9', 'Changed', 'Changed by you');
  expect(bot.messages.filter((m) => m['channel'] === 'C_TECH')).toEqual([]);
});
