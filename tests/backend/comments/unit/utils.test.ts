// The comments' pure helpers: author keys, a comment's words and threads, what a handle means and the views.
import { describe, expect, test } from 'bun:test';
import { authorKey, linearName } from '#backend/src/features/comments/utils/author.ts';
import { grantRefusal, resolveHandle } from '#backend/src/features/comments/utils/mentions.ts';
import { cleanBody, isCommentId, shownIn, threadOf } from '#backend/src/features/comments/utils/thread.ts';
import type { CommentRow, ReactionRow } from '#backend/src/features/comments/utils/types.ts';
import { reactionViews } from '#backend/src/features/comments/utils/view.ts';

const row = (fields: Partial<CommentRow>): CommentRow =>
  ({ id: 'c', parent: '', deleted: false, ...fields }) as CommentRow;

describe('authors', () => {
  test('an actor key by kind, a companion under its agent', () => {
    expect(authorKey({ kind: 'person', email: 'sara@x.dev' })).toBe('person:sara@x.dev');
    expect(authorKey({ kind: 'agent', agent: 'sara' })).toBe('agent:sara');
    expect(authorKey({ kind: 'agent', agent: 'sara', companion: 'reviewer' })).toBe('agent:sara/reviewer');
    expect(authorKey({ kind: 'linear', id: 'u1', name: 'Lin' })).toBe('linear:u1');
  });

  test('only a Linear author carries its own name', () => {
    expect(linearName({ kind: 'linear', id: 'u1', name: 'Lin' })).toBe('Lin');
    expect(linearName({ kind: 'person', email: 'sara@x.dev' })).toBeUndefined();
  });
});

describe('words and threads', () => {
  test('words are trimmed and cut at 20 000 characters', () => {
    expect(cleanBody('  hi  ')).toBe('hi');
    expect(cleanBody('a'.repeat(30_000))).toHaveLength(20_000);
  });

  test('a chosen id is 8 to 64 word characters', () => {
    expect(isCommentId('abcd-1234')).toBe(true);
    expect(isCommentId('short')).toBe(false);
    expect(isCommentId('has space in it')).toBe(false);
  });

  test('a reply goes in its parent’s thread', () => {
    expect(threadOf(row({ id: 'a', parent: '' }))).toBe('a');
    expect(threadOf(row({ id: 'b', parent: 'a' }))).toBe('a');
  });

  test('a deleted comment stays while its thread has replies', () => {
    const rows = [
      row({ id: 'a', deleted: true }),
      row({ id: 'b', parent: 'a' }),
      row({ id: 'c', deleted: true }),
      row({ id: 'd' }),
    ];
    expect(shownIn(rows).map((r) => r.id)).toEqual(['a', 'b', 'd']);
  });
});

describe('handles', () => {
  const companions = [{ agent: 'sara', handle: 'reviewer', name: 'Rex' }];

  test('one of the writer’s companions first', () => {
    const found = resolveHandle('reviewer', { mine: ['sara'], companions, person: 'omar@x.dev' });
    expect(found).toEqual({ asked: { agent: 'sara', companion: 'reviewer', name: 'Rex' } });
  });

  test('"agent" is the writer’s only agent', () => {
    expect(resolveHandle('agent', { mine: ['sara'], companions: [], person: undefined })).toEqual({
      asked: { agent: 'sara', companion: '', name: 'sara' },
    });
    expect(resolveHandle('agent', { mine: ['a', 'b'], companions: [], person: undefined })).toEqual({});
  });

  test('a person, else the writer’s agent by its id, else nobody', () => {
    expect(resolveHandle('omar', { mine: ['sara'], companions: [], person: 'omar@x.dev' })).toEqual({
      person: 'omar@x.dev',
    });
    expect(resolveHandle('sara', { mine: ['sara'], companions: [], person: undefined })).toEqual({
      asked: { agent: 'sara', companion: '', name: 'sara' },
    });
    expect(resolveHandle('nobody', { mine: ['sara'], companions: [], person: undefined })).toEqual({});
  });
});

describe('the grant refusal', () => {
  const board = { id: 'b1', key: 'ENG' } as Parameters<typeof grantRefusal>[1];
  const asked = { agent: 'sara', companion: '', name: 'sara' };

  test('someone off the board is told to ask an owner, with no offer', () => {
    const told = grantRefusal(asked, board, undefined);
    expect(told.message).toContain('ask one of its owners');
    expect('offer' in told).toBe(false);
  });

  test('a member offers work, a viewer read', () => {
    expect(grantRefusal(asked, board, 'member')).toMatchObject({ offer: { kind: 'grant', level: 'work', key: 'ENG' } });
    expect(grantRefusal(asked, board, 'viewer')).toMatchObject({ offer: { level: 'read' } });
  });
});

describe('reactions', () => {
  test('grouped by emoji in the order they came, with whether the viewer is among them', () => {
    const rows: ReactionRow[] = [
      { comment: 'c', emoji: '👍', who: 'person:a', name: 'A' },
      { comment: 'c', emoji: '🎉', who: 'person:b', name: 'B' },
      { comment: 'c', emoji: '👍', who: 'person:b', name: 'B' },
    ];
    const views = reactionViews(rows, (r) => r.name, 'person:b');
    expect(views).toEqual([
      { emoji: '👍', people: ['A', 'B'], mine: true },
      { emoji: '🎉', people: ['B'], mine: true },
    ]);
    expect(reactionViews(rows, (r) => r.name, 'person:z').every((v) => !v.mine)).toBe(true);
  });
});
