import { fresh, bot, slack } from '#tests/backend/support/companion/harness.ts';
import { beforeEach, expect, test } from 'bun:test';
import { chat } from '#backend/src/features/channels/index.ts';

beforeEach(fresh);

test('the fake Slack takes a post through the real transport', async () => {
  const ts = await chat.post('C_RANDOM', null, 'hello');
  expect(ts).toBe('1.0');
  expect(bot.messages[0]?.channel).toBe('C_RANDOM');
  expect(slack?.botUser()).toBe('BCOMPANION');
});
