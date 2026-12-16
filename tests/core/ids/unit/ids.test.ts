import { describe, expect, test } from 'bun:test';
import { ChannelId, CompanionId, IssueId, Ms, PersonId } from '#packages/core/src/ids.ts';

describe('ids and times', () => {
  test('an id is checked by its owner rule; display text never passes for one', () => {
    expect(IssueId.safeParse('01JF3Q9X0000000000000000').success).toBe(true);
    expect(IssueId.safeParse('').success).toBe(false);
    expect(CompanionId.safeParse('leafy').success).toBe(true);
    expect(CompanionId.safeParse('Leafy').success).toBe(false); // a display name
    expect(ChannelId.safeParse('work-slack').success).toBe(true);
    expect(ChannelId.safeParse('#general').success).toBe(false);
  });

  test('a person is their email, lower-cased', () => {
    expect(PersonId.parse('Sara@Example.com')).toBe(PersonId.parse('sara@example.com'));
    expect(PersonId.safeParse('sara').success).toBe(false);
  });

  test('a time is whole milliseconds', () => {
    expect(Ms.safeParse(1_800_000_000_000).success).toBe(true);
    expect(Ms.safeParse(1_800_000_000.5).success).toBe(false); // seconds with a fraction
  });
});
