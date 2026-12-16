// "The review is ready, but the GitHub App is not set up" is for the owner: where a colleague asked for the review it goes
// to the owner's DM, never into the thread the colleague reads.
import { bot, fresh, ROUTE, slack } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { useSlack } from '#backend/src/features/channels/index.ts';
import { publishReview } from '#backend/src/features/reviews/utils/publish.ts';
import { machine, newTask, type Task } from '#backend/src/features/tasks/index.ts';

beforeEach(async () => {
  await fresh();
  useSlack(slack);
});
afterEach(() => {
  mock.restore();
});

function aReviewTask(channel: string, who: string | null): Task {
  const t = newTask(channel, '500.1', 'T1', 'review', `${channel}-500.1`, '500.1', null, ROUTE, {
    party: machine.partyOf(who),
  });
  machine.beginTurn(t, who ? 'colleague' : 'owner', 'thread');
  return t;
}

test.each([
  ["a colleague's review in a channel thread", () => aReviewTask('C_TECH', 'U_ALEX')],
  ["the owner's review in a channel thread", () => aReviewTask('C_TECH', null)],
  ["a colleague's review in their own DM", () => aReviewTask('D_U_ALEX', 'U_ALEX')],
])('no GitHub App: the notice for %s goes to the owner alone', async (_, make) => {
  const t = make();
  await publishReview(t, 'box', {});
  const notice = bot.messages.filter((m) => JSON.stringify(m).includes('GitHub App is not set up'));
  expect(notice.length).toBeGreaterThan(0);
  expect(notice.every((m) => m['channel'] === 'D_OWNER')).toBe(true);
  expect(bot.messages.filter((m) => m['channel'] === t.channel && m['thread_ts'] === '500.1')).toEqual([]);
});
