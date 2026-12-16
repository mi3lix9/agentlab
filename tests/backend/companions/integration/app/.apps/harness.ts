// One companion on Slack, Telegram and WhatsApp at once (tests_apps/conftest.py): COMPANION_TEST_APPS is fixed when
// config.ts first loads, so this folder runs in a `bun test --isolate` of its own (suites.test.ts):
//   COMPANION_TEST_APPS=slack,telegram,whatsapp bun test --isolate ./tests/companion/app/integration/.apps
// Slack is faked at its client (platform's chat/slack/fake.ts), Telegram at its Bot API (telegram/fake.ts), WhatsApp at its GOWA
// bridge (whatsapp/fake.ts, the owner's phone linked), T3 at its calls.
import './apps.ts';
import { bot, fresh, receive, setSettings, t3Quiet } from '#tests/backend/support/companion/harness.ts';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spyOn } from 'bun:test';
import { chat } from '#backend/src/features/channels/index.ts';
import { TelegramTransport } from '@agentlab/platform/chat/telegram/transport';
import { WhatsappTransport } from '@agentlab/platform/chat/whatsapp/transport';
import { ROOT, config } from '#tests/backend/support/companion/env.ts';
import { routing } from '#backend/src/features/companions/index.ts';
import { settled, type Json } from '#backend/src/features/tasks/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { FakeGOWA, SECRET, event, payload } from '@agentlab/platform/chat/whatsapp/fake';
import { FakeStore, FakeTelegram, OWNER_ID, user } from '@agentlab/platform/chat/telegram/fake';
import { channelContext } from '#backend/src/features/channels/utils/companion-context.ts';

export {
  COMPANION_DIR,
  OWNER as SLACK_OWNER,
  bot,
  setSettings,
  slack,
} from '#tests/backend/support/companion/harness.ts';
export { agentSends } from '#tests/backend/support/companion/helpers-decisions.ts';
export const TG_OWNER = String(OWNER_ID);

writeFileSync(
  join(ROOT, 'secrets', 'whatsapp-gowa.env'),
  `APP_BASIC_AUTH=companion:${'a'.repeat(32)}\nWHATSAPP_WEBHOOK_SECRET=${SECRET}\n`,
);

export const api = new FakeTelegram();
export const tgStore = new FakeStore();
export const tg = new TelegramTransport(channelContext('telegram'), {
  call: api.call,
  store: tgStore,
  files: mkdtempSync(join(tmpdir(), 'tg-files-')),
  groupWaitMs: 0,
  sleep: async () => {},
});
export const gowa = new FakeGOWA();
export const wa = new WhatsappTransport(channelContext('whatsapp'), { fetcher: gowa.fetch, sleep: async () => {} });
chat.use('telegram', tg);
chat.use('whatsapp', wa);

// Every app faked and clean, the owner's phone linked on WhatsApp (the apps and gowa fixtures).
export async function freshApps(): Promise<void> {
  await fresh();
  api.reset();
  tgStore.rows = {};
  tgStore.events = [];
  tg.reset();
  await tg.connect();
  api.calls = [];
  gowa.reset();
  wa.reset();
  wa.linkPollMs = 0;
  wa.schedule = (_ms, fn, arg) => gowa.due.push([fn, arg]);
  config.learnOwner('whatsapp', '');
  config.COMP.storeDelete(Object.keys(config.COMP.storeAll()).filter((k) => k.startsWith('wa:')));
  chat.setPaused([]);
  setSettings({});
  await wa.connect();
  gowa.calls = [];
}

export interface Agent {
  started: [project: string, title: string, message: string][];
}

// A fake T3 recording the chats the bot starts.
export function agent(): Agent {
  const log: Agent = { started: [] };
  spyOn(t3, 'agentUp').mockResolvedValue(true);
  t3Quiet();
  spyOn(t3, 'send').mockResolvedValue({ ok: true });
  spyOn(t3, 'startThread').mockImplementation((project: string, title: string, msg: string) => {
    log.started.push([project, title, msg]);
    return Promise.resolve([`T_${log.started.length}`, '']);
  });
  return log;
}

// A Slack message as the bot receives it (a top-level one unless `root`).
export async function onSlack(
  channel: string,
  ts: string,
  who: string,
  text: string,
  mentioned = false,
  root: string | null = null,
): Promise<void> {
  const msg: Json = { ts, user: who, text, ...(root ? { thread_ts: root } : {}) };
  bot.thread(channel, root ?? ts).push(msg);
  const ev = { ...msg, channel, channel_type: channel.startsWith('D') ? 'im' : 'channel' };
  await receive(routing.route, ev, mentioned);
}

// A Telegram update as the poll loop receives it.
export async function onTelegram(update: Json): Promise<void> {
  await tg.handleUpdate(update);
  await settled();
}

// A WhatsApp message as GOWA's webhook delivers it (the owner's own, in their self chat unless `chat`).
export async function onWhatsapp(text: string, opts: Parameters<typeof payload>[1] = {}): Promise<void> {
  await wa.handleEvent(event('message', payload(text, opts)));
  await settled();
}

// The owner adds the bot to a Telegram group.
export async function joinGroup(chatObj: Json): Promise<void> {
  await onTelegram({
    update_id: 1,
    my_chat_member: { chat: chatObj, from: user(OWNER_ID, 'Sam'), new_chat_member: { status: 'member' } },
  });
}

// What the bot sent on Telegram: the params of its send, edit and createForumTopic calls.
export function telegramSends(): Json[] {
  return api.calls
    .filter(([m]) => m.startsWith('send') || m.startsWith('edit') || m.startsWith('createForumTopic'))
    .map(([, p]) => p);
}
