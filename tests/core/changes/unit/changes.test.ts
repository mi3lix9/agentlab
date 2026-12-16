import { describe, expect, test } from 'bun:test';
import { Changes, ChangeEvent, changes, etag } from '#packages/core/src/changes.ts';

describe('the changes feed', () => {
  test('asks after a seq given as text, as a query string carries it', () => {
    expect(changes.changes.input.parse({ after: '41' })).toEqual({ after: 41 });
    expect(changes.changes.input.safeParse({ after: '-1' }).success).toBe(false);
  });

  test('answers topics and ids only, with the seq to ask after next', () => {
    const page = { seq: 42, items: [{ topic: 'issue', id: '01JF3Q9X' }], reset: false };
    expect(Changes.parse(page)).toEqual(page);
    expect(Changes.safeParse({ ...page, items: [{ topic: '', id: 'x' }] }).success).toBe(false);
    expect(ChangeEvent.parse({ seq: 42, topic: 'board', id: '', at: 1_800_000_000_000 })).toMatchObject({ seq: 42 });
  });

  test('an ETag is the seq', () => {
    expect(etag(42)).toBe('"42"');
  });
});
