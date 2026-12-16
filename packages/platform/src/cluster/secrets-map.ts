// The one registry of the files in <data>/secrets (secrets-map.json): what each is, who uses it, what changes when it
// does, and for a channel's own files which chat app's channels have them.
import { z } from 'zod';
import map from './secrets-map.json' with { type: 'json' };
import { CHAT_APPS } from '@agentlab/core/chat-apps';

export const SecretEntry = z.object({
  label: z.string(),
  used_by: z.array(z.string()),
  apply: z.array(z.union([z.object({ copy: z.string() }), z.object({ restart: z.string() })])),
  about: z.string(),
  how: z.string(),
  note: z.string().optional(),
  channel_app: z.enum(CHAT_APPS).optional(), // a channels/{channel}/ entry: only channels of this app have it
  group: z.enum(['github', 'notes']).optional(), // what it connects a companion to; none: not the owner's to set
  required: z.boolean().optional(), // the channel does not connect without it
  generated: z.boolean().optional(), // agentctl writes it itself
});
export type SecretEntry = z.infer<typeof SecretEntry>;

export const SecretsMap = z.record(z.string(), SecretEntry);
export type SecretsMap = z.infer<typeof SecretsMap>;

const { _about: _ignored, ...entries } = map;
export const SECRETS: SecretsMap = SecretsMap.parse(entries);

const COMPANION_PREFIX = 'companions/{companion}/';

// A companion's own secret files: {file name: entry}, in the map's order.
export function companionEntries(secrets: SecretsMap = SECRETS): [string, SecretEntry][] {
  return Object.entries(secrets)
    .filter(([key]) => key.startsWith(COMPANION_PREFIX))
    .map(([key, entry]) => [key.slice(COMPANION_PREFIX.length), entry]);
}

// The files the owner of a companion sets.
export function companionKeys(secrets: SecretsMap = SECRETS): string[] {
  return companionEntries(secrets)
    .filter(([, e]) => e.group)
    .map(([f]) => f);
}
