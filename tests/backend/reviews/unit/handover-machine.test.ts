import { describe, expect, test } from 'bun:test';
import {
  HANDOVER_STATES,
  handoverMachine,
  handoverOver,
  moveHandover,
} from '#backend/src/features/reviews/handover.machine.ts';

describe('the handover machine', () => {
  test('it knows every state it keeps', () => {
    expect(new Set(Object.keys(handoverMachine.config.states ?? {}))).toEqual(new Set(HANDOVER_STATES));
  });

  test('open is taken, then answered or refused; open can be answered or refused (late) at once', () => {
    expect(moveHandover('open', { type: 'take' })).toBe('taken');
    expect(moveHandover('taken', { type: 'take' })).toBe('taken'); // a companion that lost its job takes it again
    expect(moveHandover('taken', { type: 'answer' })).toBe('done');
    expect(moveHandover('taken', { type: 'refuse' })).toBe('refused');
    expect(moveHandover('open', { type: 'answer' })).toBe('done');
    expect(moveHandover('open', { type: 'refuse' })).toBe('refused');
  });

  test('a handover over takes nothing', () => {
    expect(moveHandover('taken', { type: 'withdraw' })).toBe('withdrawn');
    for (const over of ['done', 'refused', 'withdrawn'] as const) {
      expect(handoverOver(over)).toBe(true);
      for (const type of ['take', 'answer', 'refuse', 'withdraw'] as const) {
        expect(() => moveHandover(over, { type })).toThrow(`a handover ${over} cannot take ${type}`);
      }
    }
    expect(handoverOver('taken')).toBe(false);
  });
});
