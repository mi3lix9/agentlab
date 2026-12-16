// An issue's history, append-only: every change with who made it (an actor key: person:<email>, agent:<id>[/<companion>],
// or a word such as linear or pipeline).
import { actorKey, type Actor } from '@agentlab/core/docket-model';

export function keyOf(by: Actor | string): string {
  return typeof by === 'string' ? by : actorKey(by);
}

// The kind of key an actor key is, and what is left of it.
export function splitKey(key: string): { kind: 'person' | 'agent' | 'linear' | 'word'; rest: string } {
  if (key.startsWith('person:')) return { kind: 'person', rest: key.slice('person:'.length) };
  if (key.startsWith('agent:')) return { kind: 'agent', rest: key.slice('agent:'.length) };
  if (key.startsWith('linear:')) return { kind: 'linear', rest: key.slice('linear:'.length) };
  return { kind: 'word', rest: key };
}
