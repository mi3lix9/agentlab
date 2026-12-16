// One incident's machine, ok → pressure → alerted → clearing → recovered → ok: how long each kind of alert holds
// before it alerts and before it has recovered, and the one move an event makes.
import type { AlertKind } from '@agentlab/core/host';
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import { assign, setup, transition } from 'xstate';

export type AlertState = 'ok' | 'pressure' | 'alerted' | 'clearing' | 'recovered';
export type AlertEvent = { type: 'bad'; at: number } | { type: 'good'; at: number } | { type: 'fire'; at: number };

export interface AlertContext {
  holdMs: number; // bad this long before it alerts
  clearMs: number; // good this long, once alerted, before it has recovered
  since: number; // epoch ms it turned bad
  clearSince: number; // epoch ms it turned good again after alerting
}

const held = ({ context, event }: { context: AlertContext; event: AlertEvent }): boolean =>
  event.at - context.since >= context.holdMs;
const cleared = ({ context, event }: { context: AlertContext; event: AlertEvent }): boolean =>
  event.at - context.clearSince >= context.clearMs;

export const alertMachine = setup({
  types: { context: {} as AlertContext, events: {} as AlertEvent, input: {} as { holdMs: number; clearMs: number } },
  actions: {
    alert: () => undefined, // a notice that the incident started
    recover: () => undefined, // a notice that it cleared
    markBad: assign({ since: ({ event }) => event.at }),
    markGood: assign({ clearSince: ({ event }) => event.at }),
  },
  guards: { held, cleared },
}).createMachine({
  id: 'host-alert',
  initial: 'ok',
  context: ({ input }) => ({ holdMs: input.holdMs, clearMs: input.clearMs, since: 0, clearSince: 0 }),
  states: {
    ok: {
      on: {
        bad: [
          { guard: ({ context }) => context.holdMs === 0, target: 'alerted', actions: ['markBad', 'alert'] },
          { target: 'pressure', actions: 'markBad' },
        ],
        good: { target: 'ok' },
        fire: { target: 'alerted', actions: ['markBad', 'alert'] },
      },
    },
    pressure: {
      on: {
        bad: [{ guard: 'held', target: 'alerted', actions: 'alert' }, { target: 'pressure' }],
        good: { target: 'ok' }, // brief: never alerted
        fire: { target: 'alerted', actions: 'alert' },
      },
    },
    alerted: {
      on: {
        bad: { target: 'alerted' },
        fire: { target: 'alerted' }, // the same incident again: no second alert
        good: [
          { guard: ({ context }) => context.clearMs === 0, target: 'recovered', actions: 'recover' },
          { target: 'clearing', actions: 'markGood' },
        ],
      },
    },
    clearing: {
      on: {
        bad: { target: 'alerted' },
        fire: { target: 'alerted' },
        good: [{ guard: 'cleared', target: 'recovered', actions: 'recover' }, { target: 'clearing' }],
      },
    },
    recovered: {
      on: {
        good: { target: 'ok' },
        bad: { target: 'pressure', actions: 'markBad' },
        fire: { target: 'alerted', actions: ['markBad', 'alert'] },
      },
    },
  },
});

export interface Persisted {
  value: AlertState;
  context: AlertContext;
}

export class IllegalAlertMove extends Error {}

// One event on an incident's machine: where it is now and the notice to write ('alert', 'recover' or none).
export function step(from: Persisted, event: AlertEvent): { to: Persisted; notice: 'alert' | 'recover' | null } {
  const snapshot = alertMachine.resolveState({ value: from.value, context: from.context });
  if (!snapshot.can(event)) throw new IllegalAlertMove(`host alert: ${event.type} in ${from.value}`);
  const [next, actions] = transition(alertMachine, snapshot, event);
  const names = new Set(actions.map((a) => a.type));
  const notice = names.has('alert') ? 'alert' : names.has('recover') ? 'recover' : null;
  return { to: { value: next.value, context: next.context }, notice };
}

// How long each kind waits before it alerts and before it has recovered; whether its recovery is worth a push.
export const KINDS: Readonly<Record<AlertKind, { holdMs: number; clearMs: number; recoveryNote: boolean }>> = {
  memory: { holdMs: 2 * MINUTE_MS, clearMs: 5 * MINUTE_MS, recoveryNote: true },
  autoheal: { holdMs: 0, clearMs: 2 * MINUTE_MS, recoveryNote: true },
  services: { holdMs: 5 * MINUTE_MS, clearMs: 2 * MINUTE_MS, recoveryNote: true },
  watchdog: { holdMs: 0, clearMs: 0, recoveryNote: false }, // reported once the host is back: nothing left to clear
  storage: { holdMs: 0, clearMs: 0, recoveryNote: true }, // a level crossed is one already: it clears REARM_BELOW under
};

export function fresh(kind: AlertKind): Persisted {
  const { holdMs, clearMs } = KINDS[kind];
  return { value: 'ok', context: { holdMs, clearMs, since: 0, clearSince: 0 } };
}
