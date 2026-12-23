// The history setting: forever by default, and once set the daily step deletes what is older, never a running task's.
import { fresh, setSettings } from '#tests/backend/support/companion/harness.ts';
import { beforeEach, expect, test } from 'bun:test';
import { COMP, config } from '#tests/backend/support/companion/env.ts';
import { SCHEDULES } from '#backend/src/features/companions/utils/pass.ts';
import { pruneHistory } from '#backend/src/features/companions/utils/retention.ts';

const DAY = 24 * 3600 * 1000;

const client = () => COMP.db.$client;

beforeEach(async () => {
  await fresh();
  client().run('delete from messages');
  client().run('delete from events');
  client().run('delete from tasks');
});

const titles = (): string[] =>
  (client().query('select title from messages order by title').all() as { title: string }[]).map((r) => r.title);

function sentDaysAgo(title: string, days: number, task: string | null = null): void {
  COMP.sent({ source: 'message', title, text: 'text', to: 'Alex', ...(task ? { task } : {}) });
  client()
    .query('update messages set at_ms = ?1 where title = ?2')
    .run(Date.now() - days * DAY, title);
}

test('it keeps everything by default', () => {
  expect(config.retentionDays()).toBe(0);
  sentDaysAgo('very old', 5000);
  expect(pruneHistory()).toBe(0);
  expect(titles()).toEqual(['very old']);
});

test('a choice on the page is picked up at once, and anything else keeps everything', () => {
  setSettings({ retention: '90' });
  expect(config.retentionDays()).toBe(90);
  setSettings({ retention: 'bogus' });
  expect(config.retentionDays()).toBe(0);
});

test('past its days, what is old goes and a running task keeps its messages', () => {
  client()
    .query(
      "insert into tasks (id, thread_id, status, created_ms, updated_ms) values ('live', 't-live', 'working', 0, 0)",
    )
    .run();
  sentDaysAgo('old', 100);
  sentDaysAgo('old but running', 100, 'live');
  sentDaysAgo('recent', 5);
  setSettings({ retention: '90' });
  expect(pruneHistory()).toBe(1);
  expect(titles()).toEqual(['old but running', 'recent']);
});

test('the step runs once a day', () => {
  expect(SCHEDULES.history.everyMs).toBe(DAY);
});
