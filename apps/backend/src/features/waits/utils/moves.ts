// A wait's moves: the machine takes the event and the wait is saved in the state it ends in, the only way `waits.state`
// is written. A move owes no outbox rows: nothing is told to anyone when a wait moves.
import type { Context, Effect } from 'effect';
import { apply, restore } from '@agentlab/platform/utils/machine';
import { waitMachine, type WaitEvent, type WaitState } from '@/features/waits/machine.ts';
import type { WaitsRepository } from '@/features/waits/repository.ts';

// The state the wait ends in after `event` (undefined: no such wait). A state that does not take the event throws
// IllegalStateError and the wait stays as it was.
export function moveWait(
  repo: Context.Service.Shape<typeof WaitsRepository>,
  t3RunId: string,
  event: WaitEvent,
  atMs: number,
): Effect.Effect<WaitState | undefined> {
  return repo.changeState(t3RunId, atMs, (state) => apply(waitMachine, restore(waitMachine, state), event).value);
}
