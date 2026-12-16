import { answered, DECISION } from '@/shared/utils/decision';

test('a decision is answered once: a yes is never done without the hub holding it first', () => {
  expect(DECISION.to('waiting', 'sending')).toBe('sending');
  expect(DECISION.to('sending', 'held')).toBe('held');
  expect(DECISION.to('held', 'done')).toBe('done');
  expect(DECISION.can('waiting', 'done')).toBe(false);
  expect(DECISION.can('sending', 'done')).toBe(false);
  expect(DECISION.can('done', 'sending')).toBe(false); // a decided card has no buttons
  expect(DECISION.to('failed', 'waiting')).toBe('waiting'); // a failed one can be tried again
});

test('Undo while the hub holds a yes, or while a no waits, puts the card back', () => {
  expect(DECISION.to('held', 'undoing')).toBe('undoing');
  expect(DECISION.to('undoing', 'waiting')).toBe('waiting');
  expect(DECISION.to('declining', 'waiting')).toBe('waiting');
  expect(DECISION.can('declining', 'done')).toBe(false); // a no goes to the hub before it is done
});

test('a card hides once answered, whether or not the answer has gone out yet', () => {
  expect(['held', 'declining', 'deciding', 'done'].every((s) => answered(s as never))).toBe(true);
  expect(['waiting', 'sending', 'changing', 'failed'].some((s) => answered(s as never))).toBe(false);
});
