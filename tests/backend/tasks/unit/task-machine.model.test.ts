// The companion task's machine, model-based: every snapshot reachable from a new task by a fixed alphabet of events is
// walked once and recorded; the events each state takes, the phase each shows and what a saved record comes back as are
// then asserted over that record.
import { describe, expect, test } from 'bun:test';
import { apply, can, IllegalStateError } from '@agentlab/platform/utils/machine';
import { initialTransition } from 'xstate';
import {
  phaseOf,
  stateFor,
  stateOf,
  taskMachine,
  type TaskEvent,
  type TaskSnapshot,
  type TaskState,
} from '#backend/src/features/tasks/task.machine.ts';

const LIMIT = { at: 1, resumes_at: 99, run: 'r', why: 'limit' as const };
const BEGIN: TaskEvent = { type: 'begin', by: 'owner', place: 'thread', at: 10 };
const EVENTS: TaskEvent[] = [
  BEGIN,
  { type: 'begin', by: 't3', place: 't3', at: 10 },
  { type: 'retake', by: 'colleague', place: 'thread', at: 15 },
  { type: 'nudged', at: '2026-12-12T10:00:00Z' },
  { type: 'question', asked: true },
  { type: 'question', asked: false },
  { type: 'owner_waiting', waiting: true },
  { type: 'owner_waiting', waiting: false },
  { type: 'pause', pause: LIMIT },
  { type: 'pause', pause: { ...LIMIT, why: 'signin' } },
  { type: 'resume' },
  { type: 'pause_told', at: 5 },
  { type: 'pause_untold' },
  { type: 'pause_checked', at: 6 },
  { type: 'pause_cancelled', why: 'you stopped it' },
  { type: 'end', outcome: 'answered', at: 20 },
  { type: 'end', outcome: 'asked', at: 20 },
  { type: 'end', outcome: 'silent', at: 20 },
  { type: 'end', outcome: 'stopped', at: 20, person: true },
  { type: 'stop_sent' },
  { type: 'stop_cleared' },
];

// a snapshot's identity: the turn's count only grows, so it is left out to keep the walk finite
const key = (s: TaskSnapshot): string => JSON.stringify([s.value, { ...s.context, turn: { ...s.context.turn, n: 0 } }]);

// Every snapshot reachable from a new task, and for each the types of the events it takes.
function walk(): { snapshots: TaskSnapshot[]; takes: Map<string, string[]> } {
  const first = initialTransition(taskMachine)[0];
  const seen = new Map([[key(first), first]]);
  const takes = new Map<string, string[]>();
  const queue = [first];
  for (let at = queue.shift(); at; at = queue.shift()) {
    const types = new Set<string>();
    for (const event of EVENTS) {
      if (!can(taskMachine, at, event)) continue;
      types.add(event.type);
      const next = apply(taskMachine, at, event);
      if (seen.has(key(next))) continue;
      seen.set(key(next), next);
      queue.push(next);
    }
    takes.set(key(at), [...types]);
  }
  return { snapshots: [...seen.values()], takes };
}

const walked = walk();
const at = (state: TaskState): TaskSnapshot[] => walked.snapshots.filter((s) => stateOf(s) === state);

const ANYTIME = ['question', 'owner_waiting', 'resume', 'stop_sent', 'stop_cleared'];
const LIVE = [...ANYTIME, 'retake', 'pause', 'pause_cancelled', 'end'];
const TAKES: Record<TaskState, string[]> = {
  idle: [...ANYTIME, 'begin'],
  ended: [...ANYTIME, 'begin'],
  running: [...LIVE, 'nudged'],
  asking: [...LIVE, 'nudged'],
  paused: [...LIVE, 'pause_told', 'pause_untold', 'pause_checked'],
};

describe('the task machine', () => {
  test('every state is reached, and each takes exactly the events it should', () => {
    expect(new Set<string>(walked.snapshots.map(stateOf))).toEqual(new Set(Object.keys(TAKES)));
    for (const snapshot of walked.snapshots) {
      const state = stateOf(snapshot);
      expect([state, (walked.takes.get(key(snapshot)) ?? []).toSorted()]).toEqual([state, TAKES[state].toSorted()]);
    }
  });

  test('an event a state has no way out for raises IllegalStateError', () => {
    const idle = initialTransition(taskMachine)[0];
    const refused: TaskEvent[] = [
      { type: 'end', outcome: 'answered', at: 1 },
      { type: 'pause', pause: LIMIT },
      { type: 'retake', by: 'owner', place: 'thread', at: 15 },
      { type: 'nudged', at: '2026-12-12T10:00:00Z' },
    ];
    for (const event of refused) expect(() => apply(taskMachine, idle, event)).toThrow(IllegalStateError);
    expect(() => apply(taskMachine, apply(taskMachine, idle, BEGIN), BEGIN)).toThrow(IllegalStateError); // its turn runs
  });

  test("what is saved comes back the same: the state a record's fields name is the machine's", () => {
    for (const snapshot of walked.snapshots) {
      const { turn, question, pause } = snapshot.context;
      expect(stateFor(turn, question, pause)).toBe(stateOf(snapshot));
    }
  });

  test("the phase follows the state, the outcome and the owner's waiting item", () => {
    const afterEnd = { asked: 'waiting_answer', silent: 'answered' } as Record<string, string>;
    for (const snapshot of walked.snapshots) {
      const { turn, waitingOwner } = snapshot.context;
      const outcome = turn.outcome || 'answered';
      const ended = afterEnd[outcome] ?? outcome;
      const shown = { running: 'working', asking: 'waiting_answer', paused: 'paused', idle: ended, ended }[
        stateOf(snapshot)
      ];
      expect<string>(phaseOf(snapshot)).toBe(waitingOwner ? 'waiting_owner' : shown);
    }
  });

  test("a turn ends its pause, and a person's stop counts only when none of ours was sent", () => {
    for (const snapshot of at('paused')) {
      const ended = apply(taskMachine, snapshot, { type: 'end', outcome: 'stopped', at: 20, person: true });
      expect(ended.context.pause).toBeNull();
      expect(ended.context.stopCause).toBe(snapshot.context.stopCause ?? 'person');
      expect(ended.context.turn).toMatchObject({ state: 'ended', outcome: 'stopped', ended: 20 });
    }
    for (const snapshot of at('ended')) {
      const again = apply(taskMachine, snapshot, BEGIN);
      expect(again.context).toMatchObject({ pause: null, pauseClosed: null, stopCause: null });
      expect(again.context.turn.n).toBe((snapshot.context.turn.n ?? 0) + 1);
    }
  });

  test('a turn gets one follow-up, and a message that takes it over is a new thing to answer, with none yet', () => {
    for (const snapshot of [...at('running'), ...at('asking')]) {
      const nudged = apply(taskMachine, snapshot, { type: 'nudged', at: 'then' });
      expect(nudged.context.turn.nudged).toBe('then');
      const retaken = apply(taskMachine, nudged, { type: 'retake', by: 'owner', place: 'thread', at: 99 });
      expect(retaken.context.turn).toMatchObject({ since: 99, by: 'owner' });
      expect(retaken.context.turn).not.toHaveProperty('nudged');
    }
  });

  test('a pause resumes or is cancelled into the state its question says, and is told and checked while it lasts', () => {
    for (const snapshot of at('paused')) {
      const back = snapshot.context.question ? 'asking' : 'running';
      expect(stateOf(apply(taskMachine, snapshot, { type: 'resume' }))).toBe(back);
      const cancelled = apply(taskMachine, snapshot, { type: 'pause_cancelled', why: 'x' });
      expect([stateOf(cancelled), cancelled.context.pauseClosed]).toEqual([back, 'x']);
      expect(apply(taskMachine, snapshot, { type: 'pause_told', at: 7 }).context.pause?.told).toBe(7);
      expect(apply(taskMachine, snapshot, { type: 'pause_untold' }).context.pause).not.toHaveProperty('told');
    }
  });
});
