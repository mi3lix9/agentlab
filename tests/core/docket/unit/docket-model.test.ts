import { describe, expect, test } from 'bun:test';
import {
  Actor,
  canHalt,
  canMove,
  Halt,
  handlesIn,
  IDENTIFIER,
  QUEUED_STUCK_MS,
  roleAtLeast,
  type RunWait,
  Stage,
  STAGES,
  stuckQueued,
} from '#packages/core/src/docket-model.ts';

describe('roles', () => {
  test('owner covers member covers viewer, and no role covers nothing', () => {
    expect(roleAtLeast('owner', 'member')).toBe(true);
    expect(roleAtLeast('member', 'member')).toBe(true);
    expect(roleAtLeast('viewer', 'member')).toBe(false);
    expect(roleAtLeast(undefined, 'viewer')).toBe(false);
  });
});

describe('pipeline stages', () => {
  test('every move leads to a known stage', () => {
    for (const next of Object.values(STAGES)) for (const to of next) expect(Stage.safeParse(to).success).toBe(true);
  });

  test('a run merges only after merge_ok, and a stopped or failed run can only be queued again', () => {
    expect(canMove('reviewing', 'merging')).toBe(false);
    expect(canMove('merge_ok', 'merging')).toBe(true);
    expect(canMove('stopped', 'working')).toBe(false);
    expect(canMove('working', 'stopped')).toBe(false); // a stop asked for is stopping until T3 is seen to settle it
    expect(canMove('working', 'stopping')).toBe(true);
    expect(canMove('stopping', 'stopped')).toBe(true);
    expect(canMove('failed', 'queued')).toBe(true);
  });

  test('a halt goes between requesting and confirming to halted or stuck, never out of those; the same one again is a report sent again', () => {
    expect(canHalt(null, 'stuck')).toBe(true);
    expect(canHalt('requesting', 'requesting')).toBe(true);
    expect(canHalt('requesting', 'confirming')).toBe(true);
    expect(canHalt('confirming', 'requesting')).toBe(true);
    expect(canHalt('requesting', 'halted')).toBe(true);
    expect(canHalt('confirming', 'halted')).toBe(true);
    expect(canHalt('confirming', 'stuck')).toBe(true);
    expect(canHalt('stuck', 'stuck')).toBe(true);
    expect(canHalt('stuck', 'halted')).toBe(false);
    expect(canHalt('halted', 'requesting')).toBe(false);
    expect(canHalt('halted', 'confirming')).toBe(false);
  });

  test('a halt saved as halting, before requesting and confirming, reads as requesting', () => {
    expect(Halt.parse('halting')).toBe('requesting');
    expect(Halt.parse('confirming')).toBe('confirming');
    expect(() => Halt.parse('stopped')).toThrow();
  });
});

describe('actors', () => {
  test('a person by email (normalised), an agent by id, optionally in a companion role', () => {
    expect(Actor.parse({ kind: 'person', email: ' Sara@Example.com ' })).toEqual({
      kind: 'person',
      email: 'sara@example.com',
    });
    expect(Actor.parse({ kind: 'agent', agent: 'sara', companion: 'reviewer' }).kind).toBe('agent');
    expect(Actor.safeParse({ kind: 'agent', agent: 'Sara' }).success).toBe(false);
    expect(Actor.safeParse({ kind: 'person', email: 'not an address' }).success).toBe(false);
  });
});

describe('mentions', () => {
  test('handles in order, once, without trailing dots, never inside emails, paths or code-like words', () => {
    expect(handlesIn('@Sara and @rev, then @sara again. Ask @ali.')).toEqual(['sara', 'rev', 'ali']);
    expect(handlesIn('mail me at me@example.com or see src/@types and x@y')).toEqual([]);
  });

  test('as the Python board read them: any script’s letters are word characters, a trailing dash stays', () => {
    expect(handlesIn('é@omar')).toEqual([]);
    expect(handlesIn('@sára hello')).toEqual(['sára']);
    expect(handlesIn('end with @dash- and @dots...')).toEqual(['dash-', 'dots']);
  });

  test('identifiers are a board key and a number', () => {
    expect(IDENTIFIER.test('ENG-12')).toBe(true);
    expect(IDENTIFIER.test('eng-12')).toBe(false);
  });
});

describe('a queued run that waits', () => {
  const now = 10 * QUEUED_STUCK_MS;
  const queued = (wait: RunWait | null, ago: number) => ({
    stage: 'queued' as const,
    wait,
    updated: now - ago,
  });

  test('is stuck when nothing holds it for a while, not before', () => {
    expect(stuckQueued(queued(null, QUEUED_STUCK_MS - 1), now)).toBe(false);
    expect(stuckQueued(queued(null, QUEUED_STUCK_MS), now)).toBe(true);
  });

  test('waits out a usage limit until its reset, and is stuck a while after it', () => {
    const later = { why: 'usage' as const, until: now + 3_600_000, ahead: 0 };
    expect(stuckQueued(queued(later, 3 * QUEUED_STUCK_MS), now)).toBe(false);
    const passed = { why: 'usage' as const, until: now - QUEUED_STUCK_MS, ahead: 0 };
    expect(stuckQueued(queued(passed, 3 * QUEUED_STUCK_MS), now)).toBe(true);
  });

  test('waits for a slot or its agent as long as that takes', () => {
    expect(stuckQueued(queued({ why: 'slot', until: 0, ahead: 2 }, 9 * QUEUED_STUCK_MS), now)).toBe(false);
    expect(stuckQueued(queued({ why: 'agent', until: 0, ahead: 0 }, 9 * QUEUED_STUCK_MS), now)).toBe(false);
  });

  test('is never stuck once it started', () => {
    expect(stuckQueued({ stage: 'planning', wait: null, updated: 0 }, now)).toBe(false);
  });
});
