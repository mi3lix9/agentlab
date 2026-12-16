import { expect, test } from 'vitest';
import { IllegalStateError, Machine } from '@/shared/utils/machine';

type Job = 'idle' | 'running' | 'done';

// The Machine behaviour table, the same in host, cli and companion tests (test_host.py, test_updates.py,
// test_fsm.py): [state, next, what to() returns or throws]. An unknown state throws too, though not an
// IllegalStateError: the types keep one out.
const TABLE: [string, Job, string][] = [
  ['idle', 'running', 'running'],
  ['running', 'idle', 'idle'],
  ['idle', 'done', 'IllegalStateError: job: idle -> done'],
  ['done', 'running', 'IllegalStateError: job: done -> running'],
  ['lost', 'idle', 'throws'],
];

function outcome(state: string, next: Job): string {
  const m = new Machine<Job>('job', { idle: ['running'], running: ['done', 'idle'], done: [] });
  try {
    return m.to(state as Job, next);
  } catch (e) {
    return e instanceof IllegalStateError ? `IllegalStateError: ${e.message}` : 'throws';
  }
}

test.each(TABLE)('the machine behaviour table: %s -> %s', (state, next, expected) => {
  expect(outcome(state, next)).toBe(expected);
});
