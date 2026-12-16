// What a team look or a digest did, as the case screen's "What I did" row says it: the messages it sent, a line each.
import { expect, test } from 'bun:test';
import { didLines } from '#backend/src/features/companions/utils/screens.ts';

const item = (over: Record<string, unknown>) => ({ kind: 'message', state: 'sent', to: 'colleague', ...over });

test('a team look lists the messages it sent, to whom, and nothing it only meant to send', () => {
  const lines = didLines({
    view: { kind: 'team_look', phase: 'done' },
    items: [
      item({ label: 'Ali', text: 'The  PR waits\nfor your review' }),
      item({ to: 'Bo', text: 'Thanks' }),
      item({ state: 'refused', label: 'Cy', text: 'Not sent' }),
      { kind: 'in', state: 'received', text: 'A reply' },
    ],
  });
  expect(lines).toEqual(['Ali: The PR waits for your review', 'Bo: Thanks']);
});

test('a long message is cut, and a digest says what it did the same way', () => {
  const long = 'word '.repeat(60).trim();
  const [line] = didLines({ view: { kind: 'digest', phase: 'done' }, items: [item({ label: 'You', text: long })] });
  expect(line?.endsWith('…')).toBe(true);
  expect(line?.length).toBeLessThan(150);
});

test('any other conversation has no row of what it did', () => {
  for (const kind of ['case', 'task', 'errand', 'review'] as const) {
    expect(didLines({ view: { kind, phase: 'done' }, items: [item({ label: 'Ali', text: 'Hi' })] })).toEqual([]);
  }
});
