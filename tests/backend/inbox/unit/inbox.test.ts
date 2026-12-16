// A person's snoozed rows, kept in hub.db by their real email: put off until a time, back when it passes, never past the
// longest snooze, and one person's never another's.
import { beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { MAX_DAYS } from '#backend/src/features/inbox/index.ts';
import { testHub, type TestHub } from '#tests/backend/support/hub/harness.ts';

const DAY = 86_400_000;

let t: TestHub;
beforeEach(() => {
  t = testHub();
});

describe('inbox service', () => {
  test('a row is put off, then brought back', () => {
    const until = Date.now() + DAY;
    expect(Effect.runSync(t.hub.inbox.snooze('Sara@example.com', 'scout/t1', until))).toBe('Put off for later.');
    expect(t.hub.inbox.snoozed('sara@example.com')).toEqual({ 'scout/t1': until });
    expect(Effect.runSync(t.hub.inbox.snooze('sara@example.com', 'scout/t1', 0))).toBe('Back in your inbox.');
    expect(t.hub.inbox.snoozed('sara@example.com')).toEqual({});
  });

  test("one person's snoozes are not another's", () => {
    Effect.runSync(t.hub.inbox.snooze('sara@example.com', 'scout/t1', Date.now() + DAY));
    expect(t.hub.inbox.snoozed('adam@example.com')).toEqual({});
  });

  test('a snooze is never longer than the longest', () => {
    Effect.runSync(t.hub.inbox.snooze('sara@example.com', 'scout/t1', Date.now() + 10 * MAX_DAYS * DAY));
    const [until = 0] = Object.values(t.hub.inbox.snoozed('sara@example.com'));
    expect(until).toBeLessThanOrEqual(Date.now() + MAX_DAYS * DAY);
  });

  test('an empty key is refused', () => {
    expect(Effect.runSync(Effect.flip(t.hub.inbox.snooze('sara@example.com', '', Date.now() + DAY))).message).toBe(
      'Which row?',
    );
  });
});
