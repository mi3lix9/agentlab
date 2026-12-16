// What an agent asks the host about its companions: files on the agent's own disk, since it may not open connections to
// the host. The agent writes ~/.agentlab/requests/<id>.json; the host watcher reads it (through its safe folder), acts,
// removes it and writes ~/.agentlab/results/<id>.json. Ownership is the path: an agent only names its own companions,
// and its owner's channels.
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { CHAT_APPS } from '@agentlab/core/chat-apps';
import { COMPANION_NAME } from '@agentlab/core/names';
import { ChannelId, Triggers } from '@agentlab/core/channels';
import { Effect } from 'effect';
import { writeFileAtomicEffect } from '../files/index.ts';
import * as fs from '../files/fs.ts';
import { edge } from '../io/edge.ts';
import { z } from 'zod';

export const REQUESTS_DIR = '.agentlab/requests'; // under the agent's home
export const RESULTS_DIR = '.agentlab/results';
export const MAX_REQUEST_BYTES = 64 * 1024;
export const MAX_PER_TICK = 20; // an agent flooding its folder can't keep the watcher busy
export const REQUEST_ID = /^\d{13}-[0-9a-f]{8}$/; // epoch ms, then random: in order, never reused

const App = z.enum(CHAT_APPS);
const base = z.object({
  id: z.string().regex(REQUEST_ID),
  companion: z.string().regex(COMPANION_NAME),
  at: z.number(), // epoch ms the agent asked
});

export const CompanionRequest = z.discriminatedUnion('action', [
  base.extend({ action: z.literal('create'), displayName: z.string().trim().min(1).max(60) }),
  base.extend({ action: z.literal('remove') }),
  // the value is written by the watcher at once and never reaches a job, a result or a log
  base.extend({ action: z.literal('secret'), key: z.string().min(1), value: z.string().trim().min(1) }),
  base.extend({ action: z.literal('settings'), settings: z.record(z.string(), z.unknown()) }),
  base.extend({ action: z.enum(['restart', 'stop', 'start']) }),
]);
export type CompanionRequest = z.infer<typeof CompanionRequest>;

// What an agent asks about its owner's channels (their chat-app connections): ownership is the agent's owner's, and an
// attached companion must be the agent's own.
const channelBase = z.object({
  id: z.string().regex(REQUEST_ID),
  channel: ChannelId,
  at: z.number(),
});

export const ChannelRequest = z.discriminatedUnion('action', [
  channelBase.extend({ action: z.literal('channel-create'), app: App, label: z.string().trim().min(1).max(60) }),
  channelBase.extend({ action: z.literal('channel-remove') }),
  // like a companion's secret: written at intake, never in a job
  channelBase.extend({ action: z.literal('channel-secret'), key: z.string().min(1), value: z.string().trim().min(1) }),
  channelBase.extend({
    action: z.literal('channel-attach'),
    companion: z.string().regex(COMPANION_NAME),
    name: z.string().trim().max(60),
    default: z.boolean(),
    triggers: Triggers,
    access: z.array(z.string().min(1).max(121)).max(200),
  }),
  channelBase.extend({ action: z.literal('channel-detach'), companion: z.string().regex(COMPANION_NAME) }),
  channelBase.extend({ action: z.enum(['channel-pause', 'channel-resume', 'channel-restart']) }),
  // a bot channel's one companion swapped for another of the agent's
  channelBase.extend({ action: z.literal('channel-move'), companion: z.string().regex(COMPANION_NAME) }),
  channelBase.extend({ action: z.literal('channel-rename'), label: z.string().trim().min(1).max(40) }),
  // reads, answered at intake with `data`: every channel of the owner (no channel named), or one channel's directory
  channelBase.extend({ action: z.literal('channel-list'), channel: z.literal('') }),
  channelBase.extend({ action: z.literal('channel-people') }),
  // start linking a WhatsApp channel: a pairing code for `phone`, or a QR code without one
  channelBase.extend({ action: z.literal('channel-link'), phone: z.string().regex(/^\+?\d{0,20}$/) }),
]);
export type ChannelRequest = z.infer<typeof ChannelRequest>;

export const Request = z.discriminatedUnion('action', [CompanionRequest, ChannelRequest]);
export type Request = z.infer<typeof Request>;
export type Action = Request['action'];

export function isChannelRequest(r: Request): r is ChannelRequest {
  return 'channel' in r;
}

// What a request is about, as results and the hub's feed name it: its companion, or its channel.
export function subjectOf(r: Request): { companion: string; channel: string } {
  return isChannelRequest(r) ? { companion: '', channel: r.channel } : { companion: r.companion, channel: '' };
}

export const Result = z.object({
  id: z.string().regex(REQUEST_ID),
  action: z.string(),
  companion: z.string(),
  channel: z.string().default(''),
  ok: z.boolean(),
  message: z.string(),
  data: z.unknown().optional(), // a read's answer
  at: z.number(),
});
export type Result = z.infer<typeof Result>;

export function newRequestId(now = Date.now()): string {
  return `${String(now).padStart(13, '0')}-${randomBytes(4).toString('hex')}`;
}

export function requestFile(id: string): string {
  return `${id}.json`;
}

export function resultFile(id: string): string {
  return `${id}.json`;
}

// The agent's side: 0600 from creation (it may hold a secret), renamed into place so the watcher never reads half.
export function writeRequest(home: string, request: Request): string {
  const checked = Request.parse(request);
  const dir = join(home, REQUESTS_DIR);
  const path = join(dir, requestFile(checked.id));
  edge.sync(
    fs
      .mkdir(dir, { recursive: true, mode: 0o700 })
      .pipe(Effect.andThen(writeFileAtomicEffect(path, JSON.stringify(checked), { mode: 0o600 }))),
  );
  return path;
}

export type Parsed = { ok: true; request: Request } | { ok: false; id: string | undefined; why: string };

// The host's side: a file's name and bytes (read without following links) -> the request, or why not.
export function parseRequest(fileName: string, bytes: Uint8Array): Parsed {
  const id = fileName.endsWith('.json') ? fileName.slice(0, -5) : '';
  if (!REQUEST_ID.test(id)) return { ok: false, id: undefined, why: `not a request file: ${fileName}` };
  if (bytes.byteLength > MAX_REQUEST_BYTES) return { ok: false, id, why: 'the request is too large' };
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return { ok: false, id, why: 'the request is not JSON' };
  }
  const parsed = Request.safeParse(json);
  if (!parsed.success) return { ok: false, id, why: z.prettifyError(parsed.error) };
  if (parsed.data.id !== id) return { ok: false, id, why: 'the request id does not match its file name' };
  return { ok: true, request: parsed.data };
}

// A request as it may be logged or kept: a secret's value left out.
export function redacted(request: Request): Record<string, unknown> {
  if (request.action !== 'secret' && request.action !== 'channel-secret') return { ...request };
  const { value: _value, ...rest } = request;
  return rest;
}
