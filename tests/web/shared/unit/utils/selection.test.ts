import { describe, expect, it } from 'vitest';
import { selectRange, toggleIn } from '@/shared/utils/selection';

describe('picking rows', () => {
  const order = ['a', 'b', 'c', 'd', 'e'];

  it('puts a row in the selection, and takes it out when it was there', () => {
    expect(toggleIn(['a'], 'b')).toEqual(['a', 'b']);
    expect(toggleIn(['a', 'b'], 'a')).toEqual(['b']);
  });

  it('selects the rows between the last picked and this one with Shift, either way round', () => {
    expect(selectRange(order, ['b'], 'b', 'd')).toEqual(['b', 'c', 'd']);
    expect(selectRange(order, ['e'], 'd', 'b')).toEqual(['e', 'b', 'c', 'd']);
    expect(selectRange(order, [], null, 'c')).toEqual(['c']);
  });
});
