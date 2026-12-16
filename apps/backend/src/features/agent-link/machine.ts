// One agent's Docket link as a machine: the service dials, checks with hello that it reached the agent it dialled, and
// keeps the link live; a lost link backs off and dials again; a wrong key or a wrong agent is refused and not dialled
// again until its key changes (the next render).
import { backoffMs as backoff } from '@agentlab/platform/utils/backoff';
import { assign, setup } from 'xstate';

export type LinkEvent =
  | { type: 'dial' }
  | { type: 'opened' }
  | { type: 'hello_ok' }
  | { type: 'hello_wrong'; reason: string }
  | { type: 'closed'; reason: string }
  | { type: 'refused'; reason: string }
  | { type: 'redial' }
  | { type: 'stop' };

export interface LinkContext {
  agent: string;
  attempts: number; // dials since the link was last live
  reason: string; // why it is not live
}

export const MAX_BACKOFF_MS = 60_000;

// Wait before dial n: 1 s doubling, at most a minute.
export const backoffMs = (attempts: number): number => backoff(attempts, { baseMs: 1000, capMs: MAX_BACKOFF_MS });

export const linkMachine = setup({
  types: { context: {} as LinkContext, events: {} as LinkEvent, input: {} as { agent: string } },
  delays: { backoff: ({ context }) => backoffMs(context.attempts) },
  actions: {
    countAttempt: assign({ attempts: ({ context }) => context.attempts + 1 }),
    live: assign({ attempts: 0, reason: '' }),
    why: assign({
      reason: ({ event }) => ('reason' in event ? event.reason : ''),
    }),
  },
}).createMachine({
  id: 'link',
  initial: 'idle',
  context: ({ input }) => ({ agent: input.agent, attempts: 0, reason: '' }),
  states: {
    idle: { on: { dial: { target: 'connecting', actions: 'countAttempt' } } },
    connecting: {
      on: {
        opened: { target: 'hello' },
        closed: { target: 'backoff', actions: 'why' },
        refused: { target: 'refused', actions: 'why' },
        stop: { target: 'idle' },
      },
    },
    hello: {
      on: {
        hello_ok: { target: 'live', actions: 'live' },
        hello_wrong: { target: 'refused', actions: 'why' },
        closed: { target: 'backoff', actions: 'why' },
        refused: { target: 'refused', actions: 'why' },
        stop: { target: 'idle' },
      },
    },
    live: {
      on: {
        closed: { target: 'backoff', actions: 'why' },
        refused: { target: 'refused', actions: 'why' },
        stop: { target: 'idle' },
      },
    },
    backoff: {
      after: { backoff: { target: 'connecting', actions: 'countAttempt' } },
      on: { stop: { target: 'idle' }, redial: { target: 'connecting', actions: 'countAttempt' } },
    },
    refused: { on: { redial: { target: 'connecting', actions: 'countAttempt' }, stop: { target: 'idle' } } },
  },
});
