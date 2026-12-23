// The companion page's Sent list is the messages table: a team reminder with its exact text and its team look, a vacation
// reply with its case and the chat link, the digest, and notices to the owner (which Sent's default view leaves out).
import { Companion, SentPage } from '@agentlab/core/hub-companions';
import { beforeAll, expect, test } from 'bun:test';
import { companionPage, companionSent } from '#backend/src/features/companions/utils/screens.ts';
import { COMPANION } from '#tests/backend/support/hub/fixtures.ts';
import { testHub, viewAs, type TestHub } from '#tests/backend/support/hub/harness.ts';

let t: TestHub;
beforeAll(async () => {
  t = testHub();
  await t.hub.settings.refreshStates();
});

const ADMIN = 'admin@example.com';
const sent = () => SentPage.parse(JSON.parse(JSON.stringify(companionSent(viewAs(t, ADMIN), COMPANION)))).messages;

test('Sent lists every message, newest first, with what produced it and its exact text', () => {
  const all = sent();
  expect(all.map((m) => m.at)).toEqual(all.map((m) => m.at).toSorted((a, b) => b - a));
  const reminder = all.find((m) => m.source === 'reminder');
  expect(reminder).toMatchObject({ to: 'Ali', task: 't4', ok: true });
  expect(reminder?.text).toContain('The release PR waits for your review');
  const vacation = all.find((m) => m.source === 'vacation');
  expect(vacation).toMatchObject({ to: 'Omar', task: 't2' });
  expect(vacation?.link).toContain('slack.com');
  expect(all.find((m) => m.source === 'digest')?.to).toBe('you');
  expect(all.find((m) => m.source === 'notice')?.title).toBe('Test message on Slack');
  expect(new Set(all.map((m) => m.source))).toEqual(
    new Set(['message', 'post', 'review', 'reminder', 'vacation', 'digest', 'notice']),
  );
  // the page itself has only how many, notices apart
  const page = Companion.parse(JSON.parse(JSON.stringify(companionPage(viewAs(t, ADMIN), COMPANION))));
  expect(page.sentCount).toBe(all.filter((m) => m.source !== 'notice').length);
});

test('a message that failed is listed as not sent, and a file is listed by name', () => {
  const all = sent();
  expect(all.find((m) => m.title === 'Review result for app#12')).toMatchObject({ ok: false, source: 'review' });
  expect(all.find((m) => m.title === 'Shared the report')?.files).toEqual(['report.pdf']);
});
