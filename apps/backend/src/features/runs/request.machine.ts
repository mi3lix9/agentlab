// What Docket asked of a run as a machine (run_requests.state): queued (waiting to be sent; a stop: to be OK'd by the
// agent's owner) -> sent (the agent has it) -> done (a report showed it taken); refused: it did not get through or its
// owner said no, and its dispatch job may try it again (back to queued). A steer shows in no report, so it is done as
// it is sent. A try that missed keeps it queued with why. Pure: an event its state has no way out for is refused
// (`can`), never forced; the request's row keeps the state with `why` and `sentMs`.
import { assign, setup } from 'xstate';
import { z } from 'zod';

export const RequestContext = z.object({
  kind: z.enum(['start', 'stop', 'decide', 'resume', 'steer']),
  why: z.string(), // why it missed or was refused ('' : nothing to say)
  sentMs: z.number(), // when the agent got it (0 : not yet)
});
export type RequestContext = z.infer<typeof RequestContext>;

export type RequestEvent =
  | { type: 'sent'; atMs: number } // the agent has the call
  | { type: 'missed'; why: string } // a try did not get through and the call is tried again
  | { type: 'refused'; why: string } // every try failed, the agent refused it, its owner said no, or the run ended
  | { type: 'retried' } // the hub tried a refused call again: the same request goes back in line
  | { type: 'taken' }; // a report showed the agent did it

const REFUSED = { target: 'refused', actions: 'why' } as const;
const TAKEN = { target: 'done' } as const;

export const requestMachine = setup({
  types: { context: {} as RequestContext, events: {} as RequestEvent },
  guards: {
    steer: ({ context }) => context.kind === 'steer',
  },
  actions: {
    sent: assign(({ event }) => (event.type === 'sent' ? { why: '', sentMs: event.atMs } : {})),
    why: assign(({ event }) => (event.type === 'missed' || event.type === 'refused' ? { why: event.why } : {})),
    clear: assign({ why: '' }),
  },
}).createMachine({
  id: 'run-request',
  initial: 'queued',
  context: { kind: 'start', why: '', sentMs: 0 },
  states: {
    queued: {
      on: {
        sent: [
          { guard: 'steer', target: 'done', actions: 'sent' },
          { target: 'sent', actions: 'sent' },
        ],
        missed: { actions: 'why' },
        refused: REFUSED,
        taken: TAKEN,
      },
    },
    sent: { on: { refused: REFUSED, taken: TAKEN } },
    refused: { on: { retried: { target: 'queued', actions: 'clear' } } },
    done: {},
  },
});
