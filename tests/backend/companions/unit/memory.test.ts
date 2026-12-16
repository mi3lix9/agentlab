// The companion says so when its memory jumps, and what it was doing.
import { describe, expect, test } from 'bun:test';
import { JUMP_BYTES, jumpLine } from '#backend/src/features/companions/utils/memory.ts';

const MB = 2 ** 20;

const stats = () => ({
  heapSize: 120 * MB,
  extraMemorySize: 40 * MB,
  objectTypeCounts: { Object: 5000, Array: 9000, String: 12_000, Map: 10, Set: 5, Function: 20_000 },
});

describe('jumpLine', () => {
  test('is silent on the first look and on small growth', () => {
    const read = () => {
      throw new Error('stats are read only when told');
    };
    expect(jumpLine(0, 400 * MB, '', read)).toBeNull();
    expect(jumpLine(200 * MB, 200 * MB + JUMP_BYTES - 1, '', read)).toBeNull();
    expect(jumpLine(300 * MB, 100 * MB, '', read)).toBeNull();
  });

  test('names the sizes, the step and the most common objects', () => {
    const line = jumpLine(200 * MB, 480 * MB, 'reviews', stats);
    expect(line).toBe(
      'memory jumped from 200 MB to 480 MB; heap 120 MB, outside it 40 MB; doing: reviews; most objects: Function 20000, String 12000, Array 9000, Object 5000, Map 10',
    );
  });

  test('says when no step of the pass was running', () => {
    expect(jumpLine(100 * MB, 300 * MB, '', stats)).toContain('doing: nothing in the pass');
  });
});
