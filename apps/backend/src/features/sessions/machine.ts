// The HTTPS sign-in as a machine: signed out → authorizing (the pending cookie, off to Access) → callback → signed in
// (the session cookie). Its state lives in the browser's cookies, so each request resolves it from them, sends one
// event and carries out the actions the transition names.
import { setup, transition } from 'xstate';

export type FlowState = 'signedOut' | 'authorizing' | 'signedIn' | 'failed';

export type FlowEvent =
  | { type: 'visit'; page: boolean } // any request but the callback and logout; `page`: a browser navigation
  | { type: 'callback.ok' }
  | { type: 'callback.failed' }
  | { type: 'logout' };

export type FlowAction = 'admit' | 'authorize' | 'refuse' | 'welcome' | 'reject' | 'signOut';

const actions = {
  admit: () => undefined, // let the request through as the session's person
  authorize: () => undefined, // a new pending sign-in, and off to Access
  refuse: () => undefined, // 401: a script can't follow a sign-in
  welcome: () => undefined, // the session cookie, the pending one cleared, back to where they were going
  reject: () => undefined, // 403: the callback didn't check out
  signOut: () => undefined, // the session cleared, and Access's own logout
};

const anyState = {
  'callback.ok': { target: '.signedIn', actions: 'welcome' },
  'callback.failed': { target: '.failed', actions: 'reject' },
  logout: { target: '.signedOut', actions: 'signOut' },
} as const;

export const signInFlow = setup({
  types: { events: {} as FlowEvent },
  actions,
}).createMachine({
  id: 'gate-sign-in',
  initial: 'signedOut',
  on: anyState,
  states: {
    signedOut: {
      on: {
        visit: [
          { guard: ({ event }) => event.page, target: 'authorizing', actions: 'authorize' },
          { actions: 'refuse' },
        ],
      },
    },
    authorizing: {
      on: {
        visit: [
          { guard: ({ event }) => event.page, target: 'authorizing', reenter: true, actions: 'authorize' },
          { actions: 'refuse' },
        ],
      },
    },
    signedIn: { on: { visit: { actions: 'admit' } } },
    failed: {
      on: {
        visit: [
          { guard: ({ event }) => event.page, target: 'authorizing', actions: 'authorize' },
          { actions: 'refuse' },
        ],
      },
    },
  },
});

// One step from where the cookies say the browser is: the next state and the one action to carry out.
export function step(from: FlowState, event: FlowEvent): { state: FlowState; action: FlowAction } {
  const snapshot = signInFlow.resolveState({ value: from, context: {} });
  const [next, todo] = transition(signInFlow, snapshot, event);
  const action = todo.map((a) => a.type).find((t): t is FlowAction => t in actions);
  if (!action) throw new Error(`sign-in flow: ${event.type} does nothing in ${from}`);
  return { state: next.value, action };
}
