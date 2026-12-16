// agentctl's explicit state machines (an agent's update step, the HTTPS rollout, a disk conversion) as XState machines.
// A record's state changes only through moveTo, which refuses a move the machine doesn't list: a bug, never something to
// work around.
import { createMachine, transition, type AnyStateMachine } from 'xstate';

export class IllegalStateError extends Error {}

export interface Moves<S extends string> {
  readonly name: string;
  readonly machine: AnyStateMachine;
  readonly states: readonly S[];
}

// A machine whose events are the states it moves to: from `a`, event `b` goes to `b` when `moves[a]` lists it.
export function machine<S extends string>(name: string, moves: Record<S, readonly S[]>): Moves<S> {
  const states = Object.keys(moves) as S[];
  for (const to of Object.values<readonly S[]>(moves)) {
    const unknown = to.filter((s) => !states.includes(s));
    if (unknown.length) throw new IllegalStateError(`${name}: a move to an unknown state ${unknown.join(', ')}`);
  }
  const config = Object.fromEntries(
    states.map((s) => [s, { on: Object.fromEntries(moves[s].map((to) => [to, { target: to }])) }]),
  );
  const first = states[0];
  if (first === undefined) throw new IllegalStateError(`${name} has no states`);
  return { name, states, machine: createMachine({ id: name, initial: first, states: config }) };
}

// A stored state, checked: anything the machine doesn't name throws.
export function stateOf<S extends string>(m: Moves<S>, state: string | null | undefined): S {
  if (state === null || state === undefined || !(m.states as readonly string[]).includes(state)) {
    throw new IllegalStateError(`${m.name} in no known state: ${String(state)}`);
  }
  return state as S;
}

export function canMove<S extends string>(m: Moves<S>, state: string | null | undefined, to: S): boolean {
  const from = stateOf(m, state);
  const [next] = transition(m.machine, m.machine.resolveState({ value: from, context: {} }), { type: to });
  return from !== to && next.value === to; // no machine here moves a state to itself
}

// `to`, when the machine allows the move from `state` to it.
export function moveTo<S extends string>(m: Moves<S>, state: string | null | undefined, to: S): S {
  const from = stateOf(m, state);
  if (!canMove(m, from, to)) throw new IllegalStateError(`${m.name}: ${from} -> ${to}`);
  return to;
}
