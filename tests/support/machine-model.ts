// Model-based checks for a persisted machine with no context (a record's state column): the walk visits every state once
// and records which event each takes and where it goes, so the tests that follow assert from one table.
import { expect } from 'bun:test';
import type { AnyStateMachine } from 'xstate';
import { apply, IllegalStateError, restore, statesOf } from '@agentlab/platform/utils/machine';

// state -> event type -> the state it ends in
export type Moves = Record<string, Record<string, string>>;

// Every event the machine names, tried in every state it names.
export function walk(machine: AnyStateMachine): Moves {
  const events = [...new Set(machine.events as string[])];
  const moves: Moves = {};
  for (const state of statesOf(machine)) {
    const here = restore(machine, state);
    moves[state] = {};
    for (const type of events) {
      if (here.can({ type })) moves[state][type] = String(apply(machine, here, { type }).value);
    }
  }
  return moves;
}

// state -> the states it can move to, sorted: what a table of allowed moves says.
export function targets(moves: Moves): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(moves).map(([state, on]) => [state, [...new Set(Object.values(on))].sort()]),
  );
}

// The same table as `old`, which is written as the allowed targets of each state.
export function sorted(old: Record<string, string[]>): Record<string, string[]> {
  return Object.fromEntries(Object.entries(old).map(([state, to]) => [state, [...to].sort()]));
}

// Every event a state has no way out for is refused with IllegalStateError, and an unknown stored state is too.
export function expectRefusals(machine: AnyStateMachine, moves: Moves): void {
  const events = [...new Set(machine.events as string[])];
  const wrong: string[] = [];
  for (const state of Object.keys(moves)) {
    for (const type of events) {
      if (type in (moves[state] ?? {})) continue;
      try {
        apply(machine, restore(machine, state), { type });
        wrong.push(`${state} took ${type}`);
      } catch (error) {
        if (!(error instanceof IllegalStateError)) wrong.push(`${state}/${type}: ${String(error)}`);
      }
    }
  }
  expect(wrong).toEqual([]);
  for (const bad of ['', 'nope', null, undefined]) expect(() => restore(machine, bad)).toThrow(IllegalStateError);
}
