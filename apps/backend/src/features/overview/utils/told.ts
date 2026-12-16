// The names a viewer's tab is told for a change: `<upstream>:<topic>`, a person's inbox to that person alone, and the
// upstream's name alone when anything of it may have changed.
import { emailKey } from '@agentlab/core/person-rules';
import type { Told } from './types.ts';

export function screensOf(told: Told, email: string): string[] {
  if (!told.topic) return [told.upstream];
  if (told.topic === 'inbox') return emailKey(told.id) === emailKey(email) ? [`${told.upstream}:inbox`] : [];
  return [`${told.upstream}:${told.topic}`];
}
