// The run request machine, model-based: the walk from a fresh request over every event is recorded once, as a table of
// what each state does with each event, and the rules are asserted over that table.
import { describe, expect, test } from 'bun:test';
import { IllegalStateError, apply, can, restore, statesOf } from '@agentlab/platform/utils/machine';
import { requestMachine, type RequestContext, type RequestEvent } from '#backend/src/features/runs/request.machine.ts';
import { REQUEST_KINDS, REQUEST_STATES } from '#backend/src/features/runs/view.schema.ts';

const SENT: RequestEvent = { type: 'sent', atMs: 5000 };
const MISSED: RequestEvent = { type: 'missed', why: 'down' };
const REFUSED: RequestEvent = { type: 'refused', why: 'no' };
const RETRIED: RequestEvent = { type: 'retried' };
const TAKEN: RequestEvent = { type: 'taken' };
const EVENTS = [SENT, MISSED, REFUSED, RETRIED, TAKEN];

interface Step {
  from: string;
  event: RequestEvent['type'];
  allowed: boolean;
  to?: string;
  context?: RequestContext;
}

// every (kind, state, event) reachable from a fresh request: the first pass finds the states, then each is tried
function walk(kind: RequestContext['kind']): Step[] {
  const start = { kind, why: '', sentMs: 0 };
  const seen = new Map<string, RequestContext>([['queued', start]]);
  const steps: Step[] = [];
  const todo = ['queued'];
  while (todo.length) {
    const from = todo.shift() as string;
    const context = seen.get(from) as RequestContext;
    const snapshot = restore(requestMachine, from, context);
    for (const event of EVENTS) {
      if (!can(requestMachine, snapshot, event)) {
        steps.push({ from, event: event.type, allowed: false });
        expect(() => apply(requestMachine, snapshot, event)).toThrow(IllegalStateError);
        continue;
      }
      const next = apply(requestMachine, snapshot, event);
      const to = next.value as string;
      steps.push({ from, event: event.type, allowed: true, to, context: next.context });
      if (!seen.has(to)) {
        seen.set(to, next.context);
        todo.push(to);
      }
    }
  }
  return steps;
}

const TABLE = new Map(REQUEST_KINDS.map((kind) => [kind, walk(kind)]));
const stepOf = (kind: RequestContext['kind'], from: string, event: RequestEvent['type']): Step =>
  (TABLE.get(kind) as Step[]).find((s) => s.from === from && s.event === event) as Step;

const reachedBy = (kind: RequestContext['kind']): string[] => [
  ...new Set((TABLE.get(kind) as Step[]).map((s) => s.from)),
];

// what the request moved by before the machine: the transitions the writers made
const ALLOWED: Record<string, Partial<Record<RequestEvent['type'], string>>> = {
  queued: { sent: 'sent', missed: 'queued', refused: 'refused', taken: 'done' },
  sent: { refused: 'refused', taken: 'done' },
  refused: { retried: 'queued' },
  done: {},
};

describe('the run request machine', () => {
  test('it names the stored states, and each is restored', () => {
    expect(statesOf(requestMachine).sort()).toEqual([...REQUEST_STATES].sort());
    for (const state of REQUEST_STATES) expect(restore(requestMachine, state).value).toBe(state);
    expect(() => restore(requestMachine, 'lost')).toThrow(IllegalStateError);
  });

  test('every state is reached from a fresh request, but a steer is never "sent" (done as it is sent)', () => {
    for (const kind of REQUEST_KINDS) {
      expect(reachedBy(kind).sort()).toEqual(REQUEST_STATES.filter((s) => kind !== 'steer' || s !== 'sent').sort());
    }
  });

  test('each state takes the events it did before, and refuses the rest', () => {
    for (const kind of REQUEST_KINDS) {
      for (const state of reachedBy(kind)) {
        for (const event of EVENTS) {
          const step = stepOf(kind, state, event.type);
          const to = ALLOWED[state]?.[event.type];
          expect([kind, state, event.type, step.allowed]).toEqual([kind, state, event.type, to !== undefined]);
          // a steer shows in no report: it is done as it is sent
          const expected = kind === 'steer' && state === 'queued' && event.type === 'sent' ? 'done' : to;
          expect(step.to).toBe(expected);
        }
      }
    }
  });

  test('done takes nothing, and only refused takes a retry', () => {
    for (const kind of REQUEST_KINDS) {
      for (const event of EVENTS) expect(stepOf(kind, 'done', event.type).allowed).toBe(false);
      for (const state of reachedBy(kind)) {
        expect(stepOf(kind, state, 'retried').allowed).toBe(state === 'refused');
      }
    }
  });

  test('a send notes when and clears why, a retry clears why, a miss and a refusal set it, a report keeps it', () => {
    const run = (kind: RequestContext['kind'], ...events: RequestEvent[]) => {
      const snapshot = events.reduce(
        (s, event) => apply(requestMachine, s, event),
        restore(requestMachine, 'queued', { kind, why: '', sentMs: 0 }),
      );
      return [snapshot.value, snapshot.context.why, snapshot.context.sentMs];
    };
    expect(run('start', MISSED, SENT)).toEqual(['sent', '', 5000]);
    expect(run('start', MISSED)).toEqual(['queued', 'down', 0]);
    expect(run('start', REFUSED)).toEqual(['refused', 'no', 0]);
    expect(run('start', SENT, REFUSED)).toEqual(['refused', 'no', 5000]);
    expect(run('start', SENT, REFUSED, RETRIED)).toEqual(['queued', '', 5000]);
    expect(run('stop', SENT, TAKEN)).toEqual(['done', '', 5000]);
    expect(run('steer', SENT)).toEqual(['done', '', 5000]);
  });
});
