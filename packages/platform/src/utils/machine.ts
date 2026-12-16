// The one way a persisted XState machine moves: a stored state is restored into a snapshot, an event is applied to it,
// and the result is what the record's state column is written from. An event the state has no way out for throws
// IllegalStateError, a bug, never something to work around.
import {
  transition,
  type AnyMachineSnapshot,
  type AnyStateMachine,
  type EventFromLogic,
  type SnapshotFrom,
} from 'xstate';

export class IllegalStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IllegalStateError';
  }
}

// The states a machine names at its top level.
export function statesOf(machine: AnyStateMachine): string[] {
  return Object.keys(machine.root.states);
}

// A stored state, checked: anything the machine doesn't name raises.
export function known(machine: AnyStateMachine, state: string | null | undefined): string {
  if (state === null || state === undefined || !(state in machine.root.states)) {
    throw new IllegalStateError(`${machine.id} in no known state: ${JSON.stringify(state ?? null)}`);
  }
  return state;
}

// The snapshot of a record stored in `state`, with its `context` (a machine with none takes none).
export function restore<M extends AnyStateMachine>(
  machine: M,
  state: string | null | undefined,
  context?: unknown,
): SnapshotFrom<M> {
  const value = known(machine, state);
  return machine.resolveState({ value, context }) as SnapshotFrom<M>;
}

export function can<M extends AnyStateMachine>(
  machine: M,
  snapshot: SnapshotFrom<M>,
  event: EventFromLogic<M>,
): boolean {
  return machine.resolveState(snapshot).can(event);
}

// The snapshot after `event`, or IllegalStateError when its state does not take it.
export function apply<M extends AnyStateMachine>(
  machine: M,
  snapshot: SnapshotFrom<M>,
  event: EventFromLogic<M>,
): SnapshotFrom<M> {
  if (!can(machine, snapshot, event)) {
    const at = JSON.stringify((snapshot as AnyMachineSnapshot).value);
    throw new IllegalStateError(`${machine.id}: ${at} cannot take ${(event as { type: string }).type}`);
  }
  return transition(machine, snapshot, event)[0];
}

// The state after `event` for a machine with no context: a record's state column from its old value.
export function applyState<M extends AnyStateMachine>(
  machine: M,
  state: string | null | undefined,
  event: EventFromLogic<M>,
): string {
  return (apply(machine, restore(machine, state), event) as AnyMachineSnapshot).value as string;
}

// Whether a stored state takes `event`.
export function canState<M extends AnyStateMachine>(
  machine: M,
  state: string | null | undefined,
  event: EventFromLogic<M>,
): boolean {
  return can(machine, restore(machine, state), event);
}
