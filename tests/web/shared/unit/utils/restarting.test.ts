import { act, renderHook } from '@testing-library/react';
import { useRestart } from '@/shared/utils/restarting';

describe('useRestart', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows restarting until it is up again with a later start, then nothing', () => {
    const { result, rerender } = renderHook(({ up, started }) => useRestart('a', up, started), {
      initialProps: { up: true, started: 100 },
    });
    expect(result.current.state).toBeNull();
    act(() => {
      result.current.begin();
    });
    expect(result.current.state).toBe('restarting');
    rerender({ up: true, started: 100 }); // the report from before the restart
    expect(result.current.state).toBe('restarting');
    rerender({ up: false, started: 100 });
    expect(result.current.state).toBe('restarting');
    rerender({ up: true, started: 160 });
    expect(result.current.state).toBeNull();
  });

  it('says still down after 90 s, until it comes up', () => {
    const { result, rerender } = renderHook(({ up, started }) => useRestart('b', up, started), {
      initialProps: { up: true, started: 100 },
    });
    act(() => {
      result.current.begin();
    });
    rerender({ up: false, started: 100 });
    act(() => {
      vi.advanceTimersByTime(90_000);
    });
    expect(result.current.state).toBe('down');
    rerender({ up: true, started: 100 });
    expect(result.current.state).toBeNull();
  });
});
