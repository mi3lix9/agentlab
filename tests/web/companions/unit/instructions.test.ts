import { describe, expect, it } from 'vitest';
import { overlaps, without } from '@/features/companions/utils/instructions';

describe('overlaps', () => {
  it('finds a line both boxes say, whatever its case and spacing', () => {
    const companion = 'Answer in German.\nNever promise a deadline.';
    expect(overlaps(companion, '  never   PROMISE a deadline.\nUse topics.')).toEqual([
      '  never   PROMISE a deadline.',
    ]);
  });

  it('leaves short lines and blank lines alone', () => {
    expect(overlaps('Be brief.\n\n', 'be brief.\n\n')).toEqual([]);
  });

  it('removes the shared lines from one box', () => {
    expect(without('Use topics.\nnever promise a deadline.', ['Never promise a deadline.'])).toBe('Use topics.');
  });
});
