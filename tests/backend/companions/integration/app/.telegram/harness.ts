// The shared companion code running with the Telegram transport alone (COMPANION_TEST_APPS=telegram; tests_telegram/
// conftest.py). Updates go through TelegramTransport.handleUpdate (the poll loop's code path) into routing and the real
// shared modules; only the Bot API (telegram/fake.ts), T3 and GitHub are faked, and every Bot API call is recorded.
// After every test, no Slack markup (or Markdown sent as plain text) may have reached the Bot API.
import './env.ts';
import { fresh as freshCompanion, setSettings, t3Quiet } from '#tests/backend/support/companion/harness.ts';
import { outboxTick } from '#tests/backend/support/companion/outbox-pass.ts';
import { afterEach, expect, spyOn } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chat } from '#backend/src/features/channels/index.ts';
import { TelegramTransport } from '@agentlab/platform/chat/telegram/transport';
import { ROOT, config } from '#tests/backend/support/companion/env.ts';
import { outbox } from '#backend/src/features/outbox/index.ts';
import * as requests from '#backend/src/features/cases/utils/requests.ts';
import { machine, settled, state, type Json, type Outcome, type Task } from '#backend/src/features/tasks/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { FakeStore, FakeTelegram, group, message } from '@agentlab/platform/chat/telegram/fake';
import { claudeView } from '#tests/support/t3-models.ts';
import { channelContext } from '#backend/src/features/channels/utils/companion-context.ts';

export {
  COMPANION_DIR,
  got,
  ROOT,
  ROUTE,
  setFeatures,
  setSettings,
  t3Quiet,
  taskAt,
} from '#tests/backend/support/companion/harness.ts';
export { snapshot } from '#tests/backend/support/companion/helpers-tasks.ts';

if (chat.KEYS.join(',') !== 'telegram' || chat.actsAsOwnerAnywhere())
  throw new Error('the Telegram suite needs COMPANION_TEST_APPS=telegram');

export const OWNER = '1001';
// The product-updates group the tests post to, as if set on the hub: the setting has no channel by default.
const publishField = config.SCHEMA.find((f) => f.key === 'publish_channel');
if (publishField) publishField.default = '-100555';

export const api = new FakeTelegram();
export const store = new FakeStore();
export const tg = new TelegramTransport(channelContext('telegram'), {
  call: api.call,
  store,
  token: '123:TEST-TOKEN',
  files: join(ROOT, 'tg-files'),
  groupWaitMs: 0,
  sleep: async () => {},
});
tg.fetchBytes = api.fetchBytes;
chat.use('telegram', tg);

// A fresh start: the companion's (handlers wired once, an empty state, jobs inline), a fake Bot API with nothing
// recorded, a transport that knows nothing, then connected.
export async function fresh(): Promise<FakeTelegram> {
  await freshCompanion();
  api.reset();
  store.rows = {};
  store.events = [];
  tg.reset();
  const s = state as Json;
  for (const k of ['review_batch', 'review_reruns', 'review_stacks', 'pulls', 'github_people', 'github_repos'])
    delete s[k];
  delete state.pending_requests;
  requests.known.clear();
  spyOn(t3, 'triage').mockResolvedValue({ ok: false, text: '', error: 'no quick model in tests' });
  spyOn(t3, 'models').mockResolvedValue(claudeView());
  setSettings({});
  await tg.connect();
  api.calls = [];
  return api;
}

// Slack markup that must never reach the Bot API: <@U..>, <http..>, <!channel>, :shortcodes:
export const SLACK_LEAKS: [string, RegExp][] = [
  ['user mention', /<@[UWB][A-Z0-9]+/],
  ['slack link', /<https?:\/\/[^>|]*\|/],
  ['angle link', /<https?:\/\//],
  ['broadcast', /<![a-z]+/],
  ['shortcode', /(?<![\w/:]):[a-z][a-z0-9_+-]+:(?![\w/])/],
];
const TEXT_KEYS = new Set(['text', 'markdown', 'caption', 'name']);

// [key, string] for every text-bearing field of a Bot API payload.
function strings(value: unknown, key = ''): [string, string][] {
  if (Array.isArray(value)) return value.flatMap((v) => strings(v, key));
  if (typeof value === 'object' && value !== null) return Object.entries(value).flatMap(([k, v]) => strings(v, k));
  return typeof value === 'string' && TEXT_KEYS.has(key) ? [[key, value]] : [];
}

// Slack markup, or Markdown that went out as plain text, in any recorded call.
export function leaks(fake: FakeTelegram): string[] {
  const found: string[] = [];
  for (const [method, params] of fake.calls) {
    for (const [key, text] of strings(params)) {
      for (const [label, rx] of SLACK_LEAKS)
        if (rx.test(text)) found.push(`${method}.${key}: ${label} in ${JSON.stringify(text.slice(0, 120))}`);
      const plain = !('parse_mode' in params) && key === 'text' && ['sendMessage', 'editMessageText'].includes(method);
      if (plain && /\]\((https?|tg):\/\//.test(text))
        found.push(`${method}.text: markdown link sent as plain text: ${JSON.stringify(text.slice(0, 120))}`);
    }
  }
  return found;
}

afterEach(() => {
  expect(leaks(api)).toEqual([]); // Slack markup or unrendered Markdown reached the Bot API
});

// Not used by the Telegram tests; reviews' tests import it by name.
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

// An update through the transport, and whatever its handlers started in the background.
export async function feed(update: Json): Promise<void> {
  await tg.handleUpdate(update);
  await settled();
}

// The owner (or `frm`) writes a message; its message_id.
export async function say(
  text: string | null,
  opts: { chat?: Json; frm?: Json; mid?: number } & Json = {},
): Promise<number> {
  const u = message(text, opts);
  await feed(u);
  return Number((u['message'] as Json)['message_id']);
}

// The id of the newest topic the bot created (the fake numbers them from 9000).
export function topicOf(fake: FakeTelegram): string {
  return String(9000 + fake.of('createForumTopic').length - 1);
}

const SENDS = new Set(['sendMessage', 'sendRichMessage', 'sendPhoto', 'sendDocument', 'sendVideo', 'sendMediaGroup']);

// Every message the bot sent: [method, params] of the send methods, optionally to one chat.
export function sent(fake: FakeTelegram, chatId?: number | string): [string, Json][] {
  return fake.calls
    .filter(([m, p]) => SENDS.has(m) && (chatId === undefined || p['chat_id'] === chatId))
    .map(([m, p]) => [m, p]);
}

// The text of a send or edit call, whichever form it took.
export function body(params: Json | undefined): string {
  const rich = params?.['rich_message'] as Json | undefined;
  const text = (v: unknown): string => (typeof v === 'string' ? v : '');
  return text(rich?.['markdown']) || text(params?.['text']) || text(params?.['caption']);
}

// All recorded text of the send and edit calls joined, to search.
export function everything(fake: FakeTelegram): string {
  return fake.calls
    .filter(([m]) => m.startsWith('send') || m.startsWith('edit'))
    .map(([, p]) => body(p))
    .join('\n');
}

// The bot is added to a group: the my_chat_member update the transport learns it from.
export async function joinGroup(chatObj: Json): Promise<void> {
  await feed({
    update_id: 1,
    my_chat_member: {
      chat: chatObj,
      from: { id: Number(OWNER), is_bot: false, first_name: 'Sam' },
      new_chat_member: { status: 'member' },
    },
  });
}

export const GROUP = group(-100777, 'Team');
