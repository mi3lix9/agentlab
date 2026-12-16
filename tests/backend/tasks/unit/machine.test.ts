// Every lifecycle is an explicit machine: named states, listed moves, anything else refused (features/tasks/machine.ts).
import { fresh, ROUTE } from '#tests/backend/support/companion/harness.ts';
import { beforeEach, expect, test } from 'bun:test';
import { applyState, canState, IllegalStateError, known } from '@agentlab/platform/utils/machine';
import { CALL_STATUS, STATUS_DUE } from '@agentlab/platform/chat/whatsapp/machines';
import { ASK, DRAFT, POLL, machine, newTask } from '#backend/src/features/tasks/index.ts';

beforeEach(fresh);

test('an event the state does not take is refused', () => {
  const s = applyState(DRAFT, 'pending', { type: 'post' });
  expect(() => applyState(DRAFT, s, { type: 'discard' })).toThrow(IllegalStateError); // a posted update is not thrown away
  expect(() => applyState(DRAFT, s, { type: 'discard' })).toThrow('draft: "posted" cannot take discard');
  expect(() => known(ASK, 'maybe')).toThrow(IllegalStateError);
  expect(() => known(ASK, null)).toThrow(IllegalStateError); // a record with no state at all
  expect(() => known(POLL, 'paused')).toThrow(IllegalStateError);
  expect(() => applyState(ASK, 'lost', { type: 'approve' })).toThrow(IllegalStateError);
});

test('a draft goes round posted, revising, editing and back', () => {
  let s = 'pending';
  for (const type of ['post', 'revise', 'edit', 'post'] as const) s = applyState(DRAFT, s, { type });
  expect(s).toBe('posted');
  expect(canState(DRAFT, s, { type: 'edit' })).toBe(false);
});

test('an answered question moves the phase at once', () => {
  const t = newTask('C1', '9.1', 'T9', 'x', 'f9', '9.1', null, ROUTE);
  machine.beginTurn(t, 'owner', 'thread');
  machine.setAsking(t, true);
  expect(t.phase).toBe('waiting_answer');
  machine.retakeTurn(t, 'owner', 'thread'); // a message mid-turn: before, the phase stayed waiting_answer
  machine.setAsking(t, false);
  expect(t.phase).toBe('working');
});

test('only a running turn pauses and the pause is the phase', () => {
  const t = newTask('C1', '9.2', 'T9', 'x', 'f9', '9.2', null, ROUTE);
  expect(() => {
    machine.pause(t, 1, null, 'run');
  }).toThrow('task: "idle" cannot take pause');
  machine.beginTurn(t, 'owner', 'thread');
  machine.pause(t, 1, 99, 'run');
  expect(t.phase).toBe('paused');
  expect(machine.paused(t)?.resumes_at).toBe(99);
  expect(machine.unpause(t)).toBe(true);
  expect(t.phase).toBe('working');
  expect(machine.unpause(t)).toBe(false);
});

test("a WhatsApp call's status message ends once, and one due before it shows is sent or called off once", () => {
  const ends = { finish: 'done', to_t3: 'in_t3', answer: 'answer', move: 'moved' } as const;
  for (const [type, end] of Object.entries(ends) as [keyof typeof ends, string][]) {
    expect(applyState(CALL_STATUS, 'working', { type })).toBe(end);
    for (const again of Object.keys(ends) as (keyof typeof ends)[]) {
      expect(() => applyState(CALL_STATUS, end, { type: again })).toThrow(IllegalStateError);
    }
  }
  expect(applyState(STATUS_DUE, applyState(STATUS_DUE, 'due', { type: 'send' }), { type: 'call_off' })).toBe('off');
  expect(applyState(STATUS_DUE, 'due', { type: 'call_off' })).toBe('off');
  expect(() => applyState(STATUS_DUE, 'off', { type: 'send' })).toThrow(IllegalStateError);
  expect(canState(STATUS_DUE, 'off', { type: 'call_off' })).toBe(false);
});
