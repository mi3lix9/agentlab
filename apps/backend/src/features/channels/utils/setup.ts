// What the agent that sets up channels is told of them: how long it waits for the host, what a channel looks like in the
// host's answer, the secrets and account a chat app needs, and a new channel's id.
import { randomBytes } from 'node:crypto';
import { adapter, isChatApp, sharable } from '@agentlab/core/chat-apps';
import { SECRETS } from '@agentlab/platform/cluster';
import { z } from 'zod';
import { channelSlug } from './slug.ts';

export const READ_WAIT_MS = 30_000;
export const CHANGE_WAIT_MS = 300_000; // agentctl changes the cluster and applies the stacks it touches
export const ANSWER_MS = CHANGE_WAIT_MS + 30_000;
export const WAIT_LIVE_MAX_MS = 110_000; // under the relay's own timeout; call it again to wait longer

// --- what the host answers a list with (apps/backend/src/entry/host) ---------------------------------------

export const Listed = z.array(
  z.object({
    id: z.string(),
    app: z.string(),
    label: z.string(),
    state: z.string().nullable(),
    reason: z.string().nullable(),
    detail: z.string(),
    linking: z.object({ state: z.string(), code: z.string(), qr: z.string(), error: z.string() }).nullable(),
    attached: z.array(
      z.object({
        companion: z.string(),
        yours: z.boolean(),
        name: z.string(),
        default: z.boolean(),
        triggers: z.array(z.string()),
        access: z.array(z.string()),
      }),
    ),
    secrets: z.record(z.string(), z.boolean()),
  }),
);
export type Listed = z.infer<typeof Listed>;
export type One = Listed[number];

// A bot app's channel holds one companion with no triggers; a self app's (the owner's own account) is shared.
export const accountOf = (app: string): string => (isChatApp(app) ? adapter(app).account : '');
export const isBot = (app: string): boolean => isChatApp(app) && !sharable(app);

// The secrets a person sets for a channel of `app`: never the ones agentctl makes.
export function secretsOf(app: string): { key: string; label: string; how: string; required: boolean }[] {
  if (!isChatApp(app)) return [];
  const { required, optional } = adapter(app).secrets;
  return [...required.map((k) => [k, true] as const), ...optional.map((k) => [k, false] as const)].flatMap(
    ([key, needed]) => {
      const entry = SECRETS[`channels/{channel}/${key}`];
      if (!entry || entry.generated) return [];
      return [{ key, label: entry.label.replace(/^Companion · /, ''), how: entry.how, required: needed }];
    },
  );
}

// A new channel's id from its label: a channel id's rules, made unique with a random tail (ids are cluster-wide).
export function newChannelId(label: string, app: string, tail = randomBytes(2).toString('hex')): string {
  return `${channelSlug(label, app, 30)}-${tail}`;
}

export function shown(c: One): unknown {
  return {
    ...c,
    account: accountOf(c.app),
    linking: c.linking ? { ...c.linking, qr: c.linking.qr ? '(QR image)' : '' } : null,
  };
}

export function say(c: One): string {
  const who = c.attached.map((a) => a.companion).join(', ') || 'no companion';
  const state = c.state ?? 'unknown (its service is not answering)';
  return `${c.id} (${c.label}, ${c.app}): ${state}${c.reason ? ` (${c.reason})` : ''}${c.detail ? `: ${c.detail}` : ''}; ${who}.`;
}
