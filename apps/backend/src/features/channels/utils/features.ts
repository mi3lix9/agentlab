// The features of a chat app's channel that the owner turns on or off: which of them a transport offers, and a
// feature's value on an attachment (what the owner set, checked with its field, else its default).
import type { Transport } from '@agentlab/platform/chat';
import { normalise, type Field } from '@agentlab/platform/companion';
import { featureTable } from '@/core/utils/companion-schema.ts';

// Every feature's field, by the companion's name (its words, and the trigger's default word, are the companion's own).
const fieldsOf = (companion: string): Field[] => Object.values(featureTable(companion, companion));

// The keys of the features the transport offers: those whose capability it has.
export function offered(t: Transport): string[] {
  return (Object.entries(featureTable('', '')) as [keyof Transport, Field][])
    .filter(([cap]) => t[cap])
    .map(([, f]) => f.key);
}

export function isFeature(companion: string, key: string): boolean {
  return fieldsOf(companion).some((f) => f.key === key);
}

// `stored`: what the owner set on the attachment, by feature key; undefined for a feature there is none of.
export function valueOf(companion: string, key: string, stored: Readonly<Record<string, unknown>>): unknown {
  const field = fieldsOf(companion).find((f) => f.key === key);
  if (!field) return undefined;
  return normalise(field, key in stored ? stored[key] : field.default)[0];
}
