// How an over run is kept in runs.db's columns.
import { describe, expect, test } from 'bun:test';
import { resumeToOf, stopOf } from '#backend/src/features/runs/index.ts';

describe('an over run', () => {
  test('goes back to its plan, its work or its review', () => {
    expect(['', 'plan', 'approved', 'review'].map((r) => resumeToOf(r as never))).toEqual([
      '',
      'plan',
      'work',
      'review',
    ]);
  });

  test('says why it ended and who ended it; a run going on says nothing', () => {
    expect(stopOf('working', '')).toEqual({ stopCause: '', stopBy: '' });
    expect(stopOf('merged', '')).toEqual({ stopCause: '', stopBy: '' });
    expect(stopOf('failed', 'T3 is gone')).toEqual({ stopCause: 'failed', stopBy: 'agentlab' });
    expect(stopOf('stopping', 'stopped by owner@example.com')).toEqual({
      stopCause: 'docket',
      stopBy: 'owner@example.com',
    });
    expect(stopOf('stopped', 'plan declined')).toEqual({ stopCause: 'person', stopBy: '' });
    expect(stopOf('stopped', 'the owner stopped the chat')).toEqual({ stopCause: 'docket', stopBy: '' });
  });
});
