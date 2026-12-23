// The shared companion code running with the Discord transport alone (COMPANION_TEST_APPS=discord). Gateway packets go through
// DiscordTransport.handlePacket (the gateway's code path) into routing and the real shared modules; only Discord
// (platform's chat/discord/fake.ts: gateway and REST), T3 and GitHub are faked, and every REST call is recorded. After every test, no
// Slack markup (or a shortcode, or an unconverted Markdown heading deeper than Discord's) may have reached Discord.
import './env.ts';
import { fresh as freshCompanion, setSettings, t3Quiet } from '#tests/backend/support/companion/harness.ts';
import { outboxTick } from '#tests/backend/support/companion/outbox-pass.ts';
import { afterEach, expect, spyOn } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chat } from '#backend/src/features/channels/index.ts';
import { DiscordTransport } from '@agentlab/platform/chat/discord/transport';
import { ROOT, config } from '#tests/backend/support/companion/env.ts';
import { outbox } from '#backend/src/features/outbox/index.ts';
import * as requests from '#backend/src/features/cases/utils/requests.ts';
import { machine, settled, state, type Json, type Outcome, type Task } from '#backend/src/features/tasks/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import {
  FakeDiscord,
  FakeStore,
  GENERAL,
  OTHER,
  OWNER as OWNER_PERSON,
  OWNER_ID,
  txt,
  type Person,
} from '@agentlab/platform/chat/discord/fake';
import { claudeView } from '#tests/support/t3-models.ts';
import { channelContext } from '#backend/src/features/channels/utils/companion-context.ts';

export { COMPANION_DIR, ROOT, ROUTE, got, setSettings, t3Quiet } from '#tests/backend/support/companion/harness.ts';
export { snapshot } from '#tests/backend/support/companion/helpers-tasks.ts';

if (chat.KEYS.join(',') !== 'discord' || chat.actsAsOwnerAnywhere())
  throw new Error('the Discord suite needs COMPANION_TEST_APPS=discord');

export const OWNER = `discord:${OWNER_ID}`; // as the core knows the owner
export const SERVER = `discord:${GENERAL}`; // a text channel of the owner's server
export const UPDATES = `discord:${OTHER}`; // the product-updates channel, as if set on the hub
const publishField = config.SCHEMA.find((f) => f.key === 'publish_channel');
if (publishField) publishField.default = UPDATES;

export const api = new FakeDiscord();
export const store = new FakeStore();
export const dc = new DiscordTransport(channelContext('discord'), {
  link: api,
  store,
  token: 'TEST-TOKEN',
  files: join(ROOT, 'dc-files'),
});
dc.fetchBytes = api.fetchBytes;
chat.use('discord', dc);

export const qualify = (raw: string): string => `discord:${raw}`;

// A fresh start: the companion's (handlers wired once, an empty state, jobs inline), a fake Discord with nothing recorded,
// a transport that knows nothing, then connected.
export async function fresh(): Promise<FakeDiscord> {
  await freshCompanion();
  api.reset();
  store.rows = {};
  store.events = [];
  dc.reset();
  const s = state as Json;
  for (const k of ['review_batch', 'review_reruns', 'review_stacks', 'pulls', 'github_people', 'github_repos'])
    delete s[k];
  delete state.pending_requests;
  requests.known.clear();
  spyOn(t3, 'triage').mockResolvedValue({ ok: false, text: '', error: 'no quick model in tests' });
  spyOn(t3, 'models').mockResolvedValue(claudeView());
  setSettings({});
  await dc.connect();
  api.calls = [];
  return api;
}

// The owner's DM with the bot, as the core knows it (a person's own: dmOf).
export const ownerDm = (): string => dc.dmOwner();
export const dmOf = (person: Person): string => qualify(api.dm(person.id));

// Slack markup that must never reach Discord: <@U..>, <http..|label>, <!channel>, :shortcodes:
export const SLACK_LEAKS: [string, RegExp][] = [
  ['user mention', /<@[UWB][A-Z0-9]+/],
  ['slack link', /<https?:\/\/[^>|]*\|/],
  ['broadcast', /<![a-z]+/],
  ['shortcode', /(?<![\w/:]):[a-z][a-z0-9_+-]+:(?![\w/])/],
  ['deep heading', /^#{4,}\s/m],
];

// Slack markup, a pinging mention or a message past Discord's limit in any recorded send or edit.
export function leaks(fake: FakeDiscord): string[] {
  const found: string[] = [];
  for (const [method, route, body] of fake.calls) {
    if (!['POST', 'PATCH'].includes(method) || !/\/messages(\/\d+)?$/.test(route)) continue;
    const text = txt(body?.['content']);
    for (const [label, rx] of SLACK_LEAKS)
      if (rx.test(text)) found.push(`${method} ${route}: ${label} in ${JSON.stringify(text.slice(0, 120))}`);
    if (text.length > 2000) found.push(`${method} ${route}: ${text.length} characters`);
    const allowed = (body?.['allowed_mentions'] ?? {}) as { parse?: unknown[] };
    if (body && (allowed.parse ?? ['*']).length) found.push(`${method} ${route}: mentions may ping everyone`);
  }
  return found;
}

afterEach(() => {
  expect(leaks(api)).toEqual([]); // Slack markup or a ping reached Discord
});

// Not used by the Discord tests; reviews' tests import it by name.
export function receive(): never {
  throw new Error('receive() is Slack only');
}

// The agent writes send.json (these items, or `raw` as the whole file) and the outbox takes it.
export async function agentSends(task: Task, items: unknown[], raw?: unknown): Promise<string> {
  const box = join(outbox.outboxFolder(), String(task.outbox));
  mkdirSync(box, { recursive: true });
  writeFileSync(join(box, 'send.json'), JSON.stringify(raw !== undefined ? raw : items));
  await outboxTick(task);
  await settled();
  return box;
}

// End the turn under way, as a finished chat would.
export function ended(task: Task, outcome: Outcome = 'answered'): void {
  machine.endTurn(task, outcome);
}

export interface AgentLog {
  started: [project: string, title: string, message: string][];
  sent: [thread: string, message: string][];
}

// A fake T3: idle chats that record what the bot starts and sends.
export function agent(): AgentLog {
  const got: AgentLog = { started: [], sent: [] };
  spyOn(t3, 'agentUp').mockResolvedValue(true);
  spyOn(t3, 'release').mockResolvedValue({ ok: true });
  t3Quiet();
  spyOn(t3, 'send').mockImplementation(async (tid: string, msg: string) => {
    got.sent.push([tid, msg]);
    return Promise.resolve({ ok: true });
  });
  spyOn(t3, 'startThread').mockImplementation(async (project: string, title: string, msg: string) => {
    got.started.push([project, title, msg]);
    return Promise.resolve([`T_${got.started.length}`, '']);
  });
  return got;
}

// --- helpers shared by the scenario files ---------------------------------------------------------------------------

// A gateway packet through the transport, and whatever its handlers started in the background.
export async function feed(packet: { t: string; d: Json }): Promise<void> {
  await dc.handlePacket(packet);
  await settled();
}

// Someone writes in a channel (the owner in their DM by default); the message id.
export async function say(
  text: string,
  opts: { channel?: string; by?: Person; reply?: string; files?: { name: string; data: string }[] } = {},
): Promise<string> {
  const raw = (opts.channel ?? ownerDm()).replace(/^discord:/, '');
  const packet = api.human(raw, text, {
    by: opts.by ?? OWNER_PERSON,
    ...(opts.reply ? { reply: opts.reply } : {}),
    ...(opts.files ? { files: opts.files } : {}),
  });
  await feed(packet);
  return String(packet.d['id']);
}

// The messages the bot posted, as [channel (raw id), body].
export function sent(channel?: string): [string, Json][] {
  return api.posted(channel?.replace(/^discord:/, '')).map(([c, b]) => [c, b]);
}

// The text of a send.
export function body(b: Json | undefined): string {
  return txt(b?.['content']);
}

// All text the bot sent or edited, joined, to search.
export function everything(): string {
  return api.calls
    .filter(([m, r]) => ['POST', 'PATCH'].includes(m) && /\/messages(\/\d+)?$/.test(r))
    .map(([, , b]) => body(b))
    .join('\n');
}

// The custom ids of the buttons on a message the bot sent.
export function buttons(channel: string, ts: string): string[] {
  return api.buttons(channel.replace(/^discord:/, ''), ts);
}

// Press a button of a stored message as `by` (the owner by default).
export async function press(customId: string, channel: string, ts: string, by: Person = OWNER_PERSON): Promise<void> {
  await feed(api.press(customId, channel.replace(/^discord:/, ''), ts, by));
}
