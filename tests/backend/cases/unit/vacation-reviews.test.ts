// While vacation mode is on, a pull request's author asking to stop the companion's reviews of their pull requests is handed
// to the reviews: no reply is drafted for the owner, the author is told what stopped, and the owner's digest and the hub
// record it.
import { bot, fresh, receive, setSettings } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { COMP } from '#tests/backend/support/companion/env.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { routing } from '#backend/src/features/companions/index.ts';
import * as vacation from '#backend/src/features/cases/utils/vacation.ts';
import * as digest from '#backend/src/features/cases/utils/vacation-digest.ts';
import * as reply from '#backend/src/features/cases/utils/vacation-reply.ts';
import { reviewing as reviews } from '#backend/src/features/reviews/index.ts';
import { decisions, settled, state, type Json } from '#backend/src/features/tasks/index.ts';
import { FakeGitHub, REPO } from '#tests/backend/support/companion/fakes/github.ts';
import { askReview, holdReviews } from '#tests/backend/support/companion/helpers-reviews.ts';
import { agentSends, knowName } from '#tests/backend/support/companion/helpers-decisions.ts';
import { events as eventsTable } from '@agentlab/platform/companion/tables';

const OWNER = 'U_OWNER';
let asked: string[];
let started: string[];

beforeEach(async () => {
  mock.restore();
  await fresh();
  delete state.vacation;
  decisions.reset();
  COMP.db.delete(eventsTable).run();
  await knowName(OWNER);
  await knowName('U_ALEX');
  vacation.forgetThreads();
  asked = [];
  started = [];
  spyOn(reviews, 'app').mockReturnValue(new FakeGitHub());
  holdReviews();
  setSettings({ vacation: true, github_people: [{ github: 'sam-example', slack: 'U_ALEX' }] });
  spyOn(t3, 'startThread').mockImplementation((_project, _title, prompt) => {
    started.push(prompt);
    return Promise.resolve(['T_VAC', '']);
  });
  spyOn(t3, 'triage').mockImplementation((prompt) => {
    asked.push(prompt);
    return Promise.resolve({ ok: true, text: '{"action": "stop", "which": "recent", "count": 2}', error: '' });
  });
});

afterEach(() => {
  vacation.stopSettling();
});

const events = (kind: string) =>
  COMP.db
    .select()
    .from(eventsTable)
    .all()
    .filter((e) => e.kind === kind);

const hear = (ev: Json): Promise<void> => receive(routing.route, ev, false);

async function settle(): Promise<void> {
  for (const p of Object.values(reply.record().pending)) p.last = 0;
  vacation.tick();
  await settled();
}

test("an author's stop request while the owner is away goes to the reviews, not to a drafted reply", async () => {
  state.pulls = [
    {
      id: `${REPO}#7`,
      repo: REPO,
      number: 7,
      title: 'PR 7',
      url: '',
      draft: false,
      author: 'sam-example',
      avatar: '',
      labels: [],
      additions: 0,
      deletions: 0,
      created: '',
      updated: '',
      head: 'a'.repeat(40),
      ci: '',
    },
  ];
  expect(await askReview(REPO, 7)).toBe('');
  expect(state.review_batch?.prs?.map((e) => e.state)).toEqual(['requested']);
  await hear({
    channel: 'D_ALEX',
    channel_type: 'im',
    ts: '101.0001',
    user: 'U_ALEX',
    text: 'why do you request so much / cancel the last 2 reviews',
  });
  await settle();
  expect(started).toEqual([]); // no case, no chat to draft anything
  expect(state.review_batch?.prs?.map((e) => e.state) ?? ['ended']).not.toContain('requested');
  const told = bot.messages.filter((m) => m['channel'] === 'D_U_ALEX');
  expect(told).toHaveLength(1);
  expect(JSON.stringify(told[0])).toContain('Stopped the review of');
  expect(events('vacation_reviews')).toHaveLength(1);
  expect(events('vacation_seen')).toEqual([]);
  // the stop is part of the day the digest is written from, and of the replies line the code adds to what the agent wrote
  await digest.write('daily');
  expect(started).toHaveLength(1);
  expect(started[0]).toContain('asked to stop or pause my reviews');
  const task = Object.values(state.tasks).find(digest.isDigest);
  if (!task) throw new Error('no digest turn was started');
  await agentSends(task, [{ type: 'message', to: 'digest', text: '**Needs you**\n- nothing' }]);
  expect(JSON.stringify(bot.messages.filter((m) => m['channel'] === 'D_OWNER'))).toContain(
    '1 asked to stop or pause my reviews',
  );
});
