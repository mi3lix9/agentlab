// Name rules without Zod, so the web app can use them too.
import { slugify } from './text-rules.ts';

export const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/; // one DNS label: a host name with no dots

// The agent id an email suggests: its name part as a slug, led by a letter, short enough to take a "-2" after it.
export function agentIdFromEmail(email: string): string {
  const base = slugify(email.split('@')[0] ?? '', 28) || 'agent';
  return /^[a-z]/.test(base) ? base : `a-${base}`;
}
