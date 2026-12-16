import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { useFolded } from '@agentlab/ui';

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

test('a folded group stays folded on that page alone, the next time it opens', () => {
  const first = renderHook(() => useFolded('channels'));
  act(() => {
    first.result.current[1]('slack', true);
  });
  expect(first.result.current[0].has('slack')).toBe(true);
  expect(renderHook(() => useFolded('channels')).result.current[0].has('slack')).toBe(true);
  expect(renderHook(() => useFolded('companions')).result.current[0].size).toBe(0);
  act(() => {
    first.result.current[1]('slack', false);
  });
  expect(renderHook(() => useFolded('channels')).result.current[0].size).toBe(0);
});

test('folds without a memory where the browser keeps none', () => {
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw new Error('blocked');
  });
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('blocked');
  });
  const { result } = renderHook(() => useFolded('channels'));
  act(() => {
    result.current[1]('whatsapp', true);
  });
  expect(result.current[0].has('whatsapp')).toBe(true);
});
