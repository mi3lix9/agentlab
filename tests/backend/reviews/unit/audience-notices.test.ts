// What a review says goes to who it is for: a person asked for it, so they hear it in their thread (asker); a notice of the
// batch is read by the thread it was asked in (thread); the agent's sign-in and the usage limit are the owner's alone, so
// where the batch is in a channel they go to the owner's DM and never into the channel.
import { bot, fresh, slack } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { useSlack } from '#backend/src/features/channels/index.ts';
import { tell, tellOwner } from '#backend/src/features/reviews/utils/tell.ts';

beforeEach(async () => {
  await fresh();
  useSlack(slack);
  bot.say('C_TECH', '500.1', '500.2', 'U_ALEX', 'a review please'); // Alex asked in this thread
});
afterEach(() => {
  mock.restore();
});

const where = (): [string, string | undefined][] =>
  bot.messages.map((m) => [String(m['channel']), m['thread_ts'] as string]);

test('a message for the person who asked goes to their thread; one for a person who is not in the thread is refused', async () => {
  expect(await tell('C_TECH', '500.1', 'U_ALEX', 'On it')).toBeTruthy();
  expect(where()).toEqual([['C_TECH', '500.1']]);
  bot.messages.length = 0;
  expect(await tell('C_TECH', '500.1', 'U_SAM', 'On it')).toBeNull();
  expect(where()).toEqual([]);
});

test("a notice with nobody to name is for everyone in the batch's thread", async () => {
  expect(await tell('C_TECH', '500.1', null, 'All reviews done', ':checkered_flag: done')).toBeTruthy();
  expect(where()).toEqual([['C_TECH', '500.1']]);
});

test("the sign-in notice of a batch asked in a channel goes to the owner's DM, not the channel", async () => {
  const sent = await tellOwner('C_TECH', '500.1', 'Waiting for you to sign in again', ':double_vertical_bar: sign in');
  expect(sent).toMatchObject({ channel: 'D_OWNER' });
  expect(where()).toEqual([['D_OWNER', undefined]]);
});

test("the usage-limit notice of a batch in the owner's own DM stays in that thread, and says where it is", async () => {
  const sent = await tellOwner('D_OWNER', '77.1', 'Paused for the usage limit', ':double_vertical_bar: paused');
  expect(sent?.channel).toBe('D_OWNER');
  expect(where()).toEqual([['D_OWNER', '77.1']]);
});
