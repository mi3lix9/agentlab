import { expect, test } from 'bun:test';
import { assign, setup } from 'xstate';
import {
  apply,
  applyState,
  can,
  canState,
  IllegalStateError,
  known,
  restore,
  statesOf,
} from '@agentlab/platform/utils/machine';

const job = setup({
  types: { context: {} as { tries: number }, events: {} as { type: 'start' } | { type: 'finish' } | { type: 'retry' } },
  actions: { count: assign({ tries: ({ context }) => context.tries + 1 }) },
}).createMachine({
  id: 'job',
  initial: 'idle',
  context: { tries: 0 },
  states: {
    idle: { on: { start: 'running' } },
    running: { on: { finish: 'done', retry: { target: 'idle', actions: 'count' } } },
    done: { type: 'final' },
  },
});

test('a stored state is restored with its context, and an unknown one is refused', () => {
  expect(statesOf(job)).toEqual(['idle', 'running', 'done']);
  expect(restore(job, 'running', { tries: 2 }).context.tries).toBe(2);
  expect(known(job, 'done')).toBe('done');
  for (const state of ['lost', '', null, undefined]) {
    expect(() => restore(job, state)).toThrow(IllegalStateError);
  }
});

test('an event moves the snapshot, runs its actions and is refused when the state has no way out', () => {
  const running = apply(job, restore(job, 'idle', { tries: 0 }), { type: 'start' });
  expect(running.value).toBe('running');
  const again = apply(job, running, { type: 'retry' });
  expect([again.value, again.context.tries]).toEqual(['idle', 1]);
  expect(can(job, again, { type: 'finish' })).toBe(false);
  expect(() => apply(job, again, { type: 'finish' })).toThrow(IllegalStateError);
});

test('a context-free record moves by its state string', () => {
  expect(applyState(job, 'idle', { type: 'start' })).toBe('running');
  expect(canState(job, 'done', { type: 'start' })).toBe(false);
  expect(() => applyState(job, 'done', { type: 'start' })).toThrow('job: "done" cannot take start');
});
