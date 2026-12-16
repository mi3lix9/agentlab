// A read's answer from an agent's Accounts with the epoch seconds its wire carries turned into ms (accounts.ts).
import type { Output } from '@agentlab/core';
import { nudgeFromWire, pageFromWire, type accounts, type Nudge, type Page } from '@agentlab/core/accounts';

type Calls = typeof accounts;

export function readFromWire<K extends keyof Calls>(call: K, answer: Output<Calls[K]>): Output<Calls[K]> {
  if (call === 'page') return pageFromWire(answer as Page) as Output<Calls[K]>;
  if (call === 'nudges') {
    return { nudges: (answer as { nudges: Nudge[] }).nudges.map(nudgeFromWire) } as Output<Calls[K]>;
  }
  return answer;
}
