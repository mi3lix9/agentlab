// A server stalling under its VM: the balloon, processes frozen in D, hung tasks, and when the verdict clears.
import { describe, expect, test } from 'bun:test';
import {
  balloonOf,
  FROZEN_AFTER_MS,
  hungCountOf,
  hungInLog,
  statOf,
  stallLine,
  StallWatch,
  type DProc,
  type StallSample,
} from '@agentlab/core/stall-rules';

const T0 = 1_800_000_000_000;
const MIN = 60_000;
const proc = (pid: number, comm = 'bun'): DProc => ({
  key: `${pid}:1`,
  pid,
  comm,
  wchan: 'kvm_async_pf_task_wait_schedule',
  cgroup: '/agentlab.slice/docker-ab.scope',
});
const sample = (at: number, over: Partial<StallSample> = {}): StallSample => ({
  at,
  memoryFull: 0,
  ioFull: 0,
  hungTasks: 0,
  dstate: [],
  balloon: { inflate: 1000, deflate: 900 },
  ...over,
});

describe('what the kernel prints', () => {
  test('the balloon counters of /proc/vmstat, none on a machine without one', () => {
    expect(balloonOf('nr_free_pages 5\nballoon_inflate 123\nballoon_deflate 4\n')).toEqual({
      inflate: 123,
      deflate: 4,
    });
    expect(balloonOf('nr_free_pages 5\n')).toBeNull();
  });

  test('the hung-task count, else the log lines', () => {
    expect(hungCountOf('7\n')).toBe(7);
    expect(hungCountOf(null)).toBeNull();
    expect(
      hungInLog(
        'INFO: task bun:1 blocked for more than 362 seconds.\nok\nINFO: task x:2 blocked for more than 120 seconds.',
      ),
    ).toBe(2);
    expect(hungInLog(null)).toBeNull();
  });

  test('a process stat with spaces and parentheses in its name', () => {
    const stat = `42 (my (odd) prog) D 1 ${Array.from({ length: 17 }, () => '0').join(' ')} 987654 0`;
    expect(statOf(stat)).toEqual({ comm: 'my (odd) prog', state: 'D', start: '987654' });
    expect(statOf('garbage')).toBeNull();
  });
});

describe('the verdict', () => {
  test('a quiet server is not stalling', () => {
    const w = new StallWatch();
    expect(w.look(sample(T0)).stalled).toBe(false);
    expect(w.look(sample(T0 + 5000)).stalled).toBe(false);
  });

  test('a balloon inflating fast with nothing given back is a squeeze, with its numbers; it clears when it stops', () => {
    const w = new StallWatch();
    w.look(sample(T0));
    const v = w.look(sample(T0 + MIN, { balloon: { inflate: 101_000, deflate: 920 }, memoryFull: 12 }));
    expect(v.stalled).toBe(true);
    expect(v.numbers.join(' ')).toContain('taking 391 MB a minute');
    expect(v.numbers.join(' ')).toContain('memory stalled 12%');
    expect(w.look(sample(T0 + 2 * MIN, { balloon: { inflate: 101_100, deflate: 930 } })).stalled).toBe(false);
  });

  test('a balloon that is given back as fast as it takes is not a stall', () => {
    const w = new StallWatch();
    w.look(sample(T0));
    expect(w.look(sample(T0 + MIN, { balloon: { inflate: 101_000, deflate: 99_000 } })).stalled).toBe(false);
  });

  test('a process in D for minutes is frozen; a short wait on a disk is not; it clears when it wakes', () => {
    const w = new StallWatch();
    expect(w.look(sample(T0, { dstate: [proc(7), proc(8)] })).stalled).toBe(false);
    const v = w.look(sample(T0 + FROZEN_AFTER_MS, { dstate: [proc(7)] }));
    expect(v.stalled).toBe(true);
    expect(v.numbers[0]).toContain('1 agentlab process frozen in uninterruptible I/O for up to 3 min');
    expect(v.numbers[0]).toContain('bun in kvm_async_pf_task_wait_schedule');
    expect(w.look(sample(T0 + FROZEN_AFTER_MS + 5000)).stalled).toBe(false);
  });

  test('a hung-task warning counts for ten minutes', () => {
    const w = new StallWatch();
    w.look(sample(T0, { hungTasks: 3 }));
    expect(w.look(sample(T0 + 5000, { hungTasks: 4 })).stalled).toBe(true);
    expect(w.look(sample(T0 + 9 * MIN, { hungTasks: 4 })).stalled).toBe(true);
    expect(w.look(sample(T0 + 11 * MIN, { hungTasks: 4 })).stalled).toBe(false);
  });

  test('the status line says what is wrong while the verdict is fresh', () => {
    const file = { at: T0, stalled: true, numbers: ['2 agentlab processes frozen'] };
    const line = stallLine(file, T0 + MIN);
    expect(line).toStartWith('The server is stalling: ');
    expect(line).toContain('contact the provider');
    expect(line).toContain('A reboot clears frozen processes');
    expect(line).toContain('2 agentlab processes frozen');
    expect(stallLine(file, T0 + 11 * MIN)).toBe('');
    expect(stallLine({ ...file, stalled: false }, T0)).toBe('');
    expect(stallLine(null, T0)).toBe('');
  });
});
