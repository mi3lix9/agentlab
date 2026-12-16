// An issue's sync with Linear as a machine: ok, then pending when something changed here that Linear lacks, then ok or
// error as its push ends. `rev` counts the changes waiting to go: a push settles only the revision it read, so an edit
// made during a push keeps the issue pending and its own push goes next.
import { assign, setup, transition } from 'xstate';
import { nextRev } from '@/features/issues/index.ts';

export type SyncState = 'ok' | 'pending' | 'error';

export type SyncEvent =
  | { type: 'changed' }
  | { type: 'pushed'; rev: number }
  | { type: 'failed'; rev: number; note: string }
  | { type: 'pulled' };

export interface SyncContext {
  rev: number;
  note: string;
}

const current = ({ context, event }: { context: SyncContext; event: SyncEvent }) =>
  'rev' in event && context.rev === event.rev;

export const syncMachine = setup({
  types: { context: {} as SyncContext, events: {} as SyncEvent },
  guards: { current },
  actions: {
    bump: assign({ rev: ({ context }) => nextRev(context.rev), note: '' }),
    clear: assign({ note: '' }),
    why: assign({ note: ({ event }) => (event.type === 'failed' ? event.note : '') }),
  },
}).createMachine({
  id: 'issue-sync',
  initial: 'ok',
  context: { rev: 0, note: '' },
  states: {
    ok: { on: { changed: { target: 'pending', actions: 'bump' } } },
    pending: {
      on: {
        changed: { target: 'pending', actions: 'bump' },
        pushed: { target: 'ok', guard: 'current', actions: 'clear' },
        failed: { target: 'error', guard: 'current', actions: 'why' },
      },
    },
    error: {
      on: {
        changed: { target: 'pending', actions: 'bump' },
        pulled: { target: 'ok', actions: 'clear' },
      },
    },
  },
});

export type SyncSnapshot = ReturnType<typeof restoreSync>;

export function restoreSync(state: SyncState, context: SyncContext) {
  return syncMachine.resolveState({ value: state, context: { rev: context.rev, note: context.note } });
}

// The sync as it stands after the event; one its state does not take (a push that was not the latest) changes nothing.
export function moveSync(state: SyncState, context: SyncContext, event: SyncEvent): { state: SyncState } & SyncContext {
  const next = transition(syncMachine, restoreSync(state, context), event)[0];
  return { ...next.context, state: next.value };
}
