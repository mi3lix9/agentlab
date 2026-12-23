// The Secrets page and the changes to a secret.
import { asString as str } from '@agentlab/platform/utils/json';
import { Effect } from 'effect';
import { Refusal } from '@/core/answer.ts';
import { HubForbidden, mineSecret, type Json, type View, type ViewServices } from '@/features/display/index.ts';
import type { SecretRow } from './types.ts';

// The name of a secret this admin may open: another person's companion's secrets are refused.
export function ownSecret(v: View, name: string): string {
  if (!mineSecret(v.ctx, name)) throw new HubForbidden({ message: 'not yours' });
  return name;
}

// Writes down that this person read a secret's value (the name, never the value). A log that cannot be written refuses
// the read: nothing is shown that was not recorded.
export function noteRead(v: View, name: string): Effect.Effect<void, Refusal> {
  const event = {
    service: 'hub',
    action: 'secret.read',
    who: v.ctx.viewer.email,
    target: name,
    from: v.from,
    host: v.ctx.host,
  } as const;
  return (v.services.audit?.record(event) ?? Effect.void).pipe(
    Effect.mapError((error) => {
      v.services.log.error(`admin audit log: ${error.message}`);
      return new Refusal('The audit log cannot be written, so the value is not shown.');
    }),
  );
}

export function effect(s: SecretRow): string {
  if (!s.known) return 'Not mapped yet: nothing happens on change.';
  const parts: string[] = [];
  for (const r of s.apply) {
    if ('copy' in r) parts.push('copied into the agent');
    else if (r['restart'] !== undefined) parts.push(`restarts ${r['restart'].replace(/-+$/, '')}`);
  }
  return parts.length ? `On change: ${parts.join(', ')}.` : s.note || 'Read when used: nothing to apply.';
}

// What a change does, as filter categories: restart, copy, read or unmapped.
export function kinds(s: SecretRow): string[] {
  if (!s.known) return ['unmapped'];
  const found = new Set<string>();
  for (const r of s.apply) {
    if ('copy' in r) found.add('copy');
    else if ('restart' in r) found.add('restart');
  }
  return found.size ? [...found].sort() : ['read'];
}

export async function secrets(v: View): Promise<Json> {
  const mine = v.services.secrets.all().filter((s) => mineSecret(v.ctx, s.name));
  const items = mine.map((s) => ({
    name: s.name,
    label: s.label,
    used_by: s.used_by,
    about: s.about,
    how: s.how,
    modified: s.modified,
    versions: s.versions,
    group: s.group,
    effect: effect(s),
    kinds: kinds(s),
  }));
  const events = (await v.services.host.snapshot()).events.filter((e) => e.kind === 'secret').slice(0, 20);
  return { items, events };
}

export function secret(h: ViewServices, what: string, b: Json): string {
  const name = str(b['name']);
  if (what === 'save')
    return h.secrets.save(name, str(b['value'])) ? `${name} saved; it applies within 30 s.` : 'No change.';
  if (what === 'create') {
    h.secrets.save(name, str(b['value']), true);
    return `${name} added.`;
  }
  if (what === 'delete') {
    h.secrets.delete(name);
    return `${name} deleted, with its versions.`;
  }
  if (typeof b['version'] !== 'string') throw new Refusal('Which version?');
  h.secrets.restore(name, b['version']);
  return `${name} restored; it applies within 30 s.`;
}
