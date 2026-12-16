// The companion page's Sent list is the messages table: a team reminder with its exact text and its team look, a vacation
// reply with its case and the chat link, the digest, and notices to the owner (which Sent's default view leaves out).
import { Companion } from '@agentlab/core/hub-companions';
import { beforeAll, expect, test } from 'bun:test';
import { companionPage } from '#backend/src/features/companions/utils/screens.ts';
import { COMPANION } from '#tests/backend/support/hub/fixtures.ts';
import { testHub, viewAs, type TestHub } from '#tests/backend/support/hub/harness.ts';

let t: TestHub;
beforeAll(async () => {
  t = testHub();
  await t.hub.settings.refreshStates();
});

const sentOf = (who: string) => Companion.parse(JSON.parse(JSON.stringify(companionPage(viewAs(t, who), COMPANION))));

test('Sent lists every message, newest first, with what produced it and its exact text', () => {
  const page = sentOf('admin@example.com');
  const sent = page.delivered ?? [];
  expect(sent.map((m) => m.at)).toEqual(sent.map((m) => m.at).toSorted((a, b) => b - a));
  const reminder = sent.find((m) => m.source === 'reminder');
  expect(reminder).toMatchObject({ to: 'Ali', task: 't4', ok: true });
  expect(reminder?.text).toContain('The release PR waits for your review');
  const vacation = sent.find((m) => m.source === 'vacation');
  expect(vacation).toMatchObject({ to: 'Omar', task: 't2' });
  expect(vacation?.link).toContain('slack.com');
  expect(sent.find((m) => m.source === 'digest')?.to).toBe('you');
  expect(sent.find((m) => m.source === 'notice')?.title).toBe('Test message on Slack');
  expect(new Set(sent.map((m) => m.source))).toEqual(
    new Set(['message', 'post', 'review', 'reminder', 'vacation', 'digest', 'notice']),
  );
  expect(page.sentThisWeek.length).toBe(sent.length); // all of the fixture's are within the week
});

test('a message that failed is listed as not sent, and a file is listed by name', () => {
  const sent = sentOf('admin@example.com').delivered ?? [];
  expect(sent.find((m) => m.title === 'Review result for app#12')).toMatchObject({ ok: false, source: 'review' });
  expect(sent.find((m) => m.title === 'Shared the report')?.files).toEqual(['report.pdf']);
});
