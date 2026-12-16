// A review's chat follows the review's own state through the manager: a review whose stop did not take keeps its chat in the
// owner's list until T3 shows it idle, and a finished review whose event was missed is settled by the reconcile pass.
import { chatsSettled, fresh, slack } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { events } from '@agentlab/platform/companion/tables';
import { COMP } from '#tests/backend/support/companion/env.ts';
import { bridgeClient as t3, projects } from '#backend/src/features/chats/index.ts';
import { chatState, ChatStateService } from '#backend/src/features/chat-state/index.ts';
import { chatStates } from '#backend/src/features/chat-state/schema.ts';
import { useService } from '#backend/src/core/companion-runtime.ts';
import { reviewing as reviews } from '#backend/src/features/reviews/index.ts';
import { transition } from '#backend/src/features/reviews/utils/lifecycle.ts';
import { keyOf, settled, state, type Task } from '#backend/src/features/tasks/index.ts';
import { FakeGitHub, REPO } from '#tests/backend/support/companion/fakes/github.ts';
import { askReview, holdReviews, type ReviewQueue } from '#tests/backend/support/companion/helpers-reviews.ts';

const CATCH_UP = 'chat-state-catch-up';
let q: ReviewQueue;

afterEach(() => {
  mock.restore();
});

beforeEach(async () => {
  await fresh();
  spyOn(reviews, 'app').mockReturnValue(new FakeGitHub());
  if (slack) spyOn(slack, 'botIn').mockResolvedValue(true);
  const platform = { title: 'app', root: '/workspace/platform', names: new Set([REPO]), vocab: new Set<string>() };
  projects.useProfiles(() => new Map([['p', platform]]));
  for (const k of ['pulls', 'review_batch', 'review_ended', 'review_reruns', 'review_stacks'] as const) delete state[k];
  COMP.db.delete(events).run();
  COMP.db.delete(chatStates).run();
  COMP.markDone(CATCH_UP);
  spyOn(t3, 'startThread').mockResolvedValue(['T_REV1', '']);
  q = holdReviews();
});

async function started(
  number = 5922,
): Promise<{ task: Task; entry: NonNullable<ReturnType<typeof reviews.entryOfTask>> }> {
  expect(await askReview(REPO, number)).toBe('');
  await q.poll();
  const [, task] = reviews.latest(`${REPO}#${number}`);
  const entry = task ? reviews.entryOfTask(keyOf(task)) : undefined;
  if (!task || !entry) throw new Error(`no review of ${number}`);
  return { task, entry };
}

const row = (thread: string) => useService(ChatStateService, (s) => s.get(thread));

test('a review whose stop did not take keeps its chat in the owner’s list while T3 shows it running, then settles it', async () => {
  const { task, entry } = await started();
  spyOn(t3, 'hasOpenRun').mockResolvedValue(true);
  spyOn(t3, 'settles').mockResolvedValue(false);
  transition(entry, 'failed', { note: 'Cancelled by the owner, but T3 still shows it running: stop it in T3' });
  await settled();
  expect(entry.state).toBe('failed');
  expect(chatsSettled).toEqual([]);
  expect(row('T_REV1')).toMatchObject({ ownerType: 'review', ownerKey: keyOf(task), state: 'active' });
  // the owner stops it in T3: it leaves their list at the next pass
  spyOn(t3, 'hasOpenRun').mockResolvedValue(false);
  await chatState.reconcile();
  expect(chatsSettled).toEqual(['T_REV1']);
});

test('a finished review whose chat was left active by a missed event is settled by the reconcile pass, once, with its trace step', async () => {
  const { task, entry } = await started();
  entry.state = 'approved'; // the move was made, and the event that tells the manager was lost (a restart)
  await chatState.reconcile();
  await chatState.reconcile();
  expect(chatsSettled).toEqual(['T_REV1']);
  const traced = COMP.db
    .select()
    .from(events)
    .where(eq(events.task, keyOf(task)))
    .all();
  expect(traced.filter((e) => e.title === 'Chat settled')).toHaveLength(1);
});
