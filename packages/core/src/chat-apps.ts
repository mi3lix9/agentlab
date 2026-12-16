// The chat apps a companion can live in, one adapter each: everything that differs by app is declared here, and the
// companion, hub, host, agentctl and agent-tools read it instead of naming an app. Adding an app = its entry here (and in
// CHAT_APPS) plus its adapter folder packages/platform/src/chat/<id>/ (link, transport, format, fake; index.ts exports
// `adapter`), which @agentlab/platform/chat/registry loads by id.
//
// Ids: an app with `qualified: true` writes every id it hands out (channel, thread root's channel, user) as
// "<app>:<raw>", and strips the prefix only where it calls its own API, so its ids never pass for another app's. The
// apps that predate this (Slack, Telegram, WhatsApp) keep their bare ids, recognised by `legacyId`; nothing stored is
// migrated. appOfId reads a qualified prefix first, then the legacy rules in registry order.

export type Markup = 'slack' | 'markdown';
export type Pairing = 'bot' | 'device';
// How a channel of it signs in: as a bot of its own (one companion, addressed by @mention, DM or a reply), or as the
// owner's own account (several companions, each called by its trigger words).
export type Account = 'bot' | 'self';

export interface ChatAdapter {
  readonly id: string;
  readonly name: string; // 'Discord', as people read it
  readonly icon: string; // SVG path (24×24 viewBox, stroked) the hub draws for it
  // Ids: qualified ("<id>:<raw>") or recognised bare by legacyId.
  readonly qualified: boolean;
  readonly legacyId?: RegExp;
  readonly rawId: RegExp; // one raw person id (no prefix) of this app: what settings and inputs may hold
  // A message file's field only this app's files carry (Slack's none: the fallback app has fileKey '').
  readonly fileKey: string;
  // Secret files in the channel's secrets folder; the owner file holds the owner's raw id ('' = learnt by linking);
  // `optional` ones it uses when there (Slack's owner token and Web API base).
  readonly secrets: {
    readonly owner: string;
    readonly token: string;
    readonly required: readonly string[];
    readonly optional: readonly string[];
  };
  // The prefix of every store row its transport keeps ('tg:'); '' when it keeps none.
  readonly storeKeys: string;
  // How the hub and agent-tools talk about it.
  readonly words: {
    readonly made: string; // what the person creates for it: 'app', 'bot', 'bridge'
    readonly dm: string; // where the owner talks to it one to one: 'your Discord DM'
    readonly dmShort: string; // the same without "your": 'Discord DM'
    readonly noPeople: string;
    readonly about: string;
    readonly channelMark: string; // '#' or ''
  };
  readonly markup: Markup;
  readonly pairing: Pairing;
  readonly account: Account;
  readonly byNumber: boolean; // its people are added by phone number (WhatsApp)
  readonly workspace: boolean; // has a workspace: team mode, errands as the owner, "everyone" review requests (Slack)
  readonly requestsChannel: boolean; // can hold the review-requests channel
  // The steps agent-tools prints for setting up a channel of it (`channel add`); `link` says where its one-click app
  // link is, where the app has one (Slack's manifest), else ''. '' = nothing to print.
  setup(name: string, displayName: string, link?: string): string;
}

const SLACK: ChatAdapter = {
  id: 'slack',
  name: 'Slack',
  icon: 'M9.5 3.5a2 2 0 1 0 0 4h2v-2a2 2 0 0 0-2-2zM9.5 9.5h-5a2 2 0 1 0 0 4h5a2 2 0 1 0 0-4zM20.5 9.5a2 2 0 1 0-4 0v2h2a2 2 0 0 0 2-2zM14.5 9.5v-5a2 2 0 1 0-4 0M14.5 20.5a2 2 0 1 0 0-4h-2v2a2 2 0 0 0 2 2zM14.5 14.5h5a2 2 0 1 0 0-4h-5a2 2 0 1 0 0 4zM3.5 14.5a2 2 0 1 0 4 0v-2h-2a2 2 0 0 0-2 2zM9.5 14.5v5a2 2 0 1 0 4 0',
  qualified: false,
  legacyId: /^-?[A-Za-z0-9_]{1,40}$/, // U.., C.., D.., G.. (and test ids like U_OWNER)
  rawId: /^-?[A-Za-z0-9_]{1,40}$/,
  fileKey: '',
  secrets: {
    owner: 'owner.txt',
    token: 'bot-token.txt',
    required: ['owner.txt', 'bot-token.txt', 'app-token.txt'],
    optional: ['user-token.txt', 'api-url.txt'],
  },
  storeKeys: '',
  words: {
    made: 'app',
    dm: 'your Slack DM',
    dmShort: 'Slack DM',
    noPeople: 'Waiting for the Slack member list…',
    about: "A bot in your workspace's channels and DMs.",
    channelMark: '#',
  },
  markup: 'slack',
  pairing: 'bot',
  account: 'bot',
  byNumber: false,
  workspace: true,
  requestsChannel: true,
  setup: (_name, _displayName, link = '') =>
    link ? `Slack app: the person opens this link, picks their workspace and creates the app:\n${link}` : '',
};

const TELEGRAM: ChatAdapter = {
  id: 'telegram',
  name: 'Telegram',
  icon: 'M21 4 3 11l6 2.5L11 20l3.5-4 4.5 3.5zM9 13.5l8-6-6 7.5',
  qualified: false,
  legacyId: /^(-?\d+|guest_[A-Za-z0-9_-]+)$/, // a chat id, or a guest chat (`guest_<chat>_<conversation>`, guest mode)
  rawId: /^-?\d{1,40}$/,
  fileKey: 'file_id',
  secrets: {
    owner: 'telegram-owner.txt',
    token: 'telegram-bot-token.txt',
    required: ['telegram-owner.txt', 'telegram-bot-token.txt'],
    optional: [],
  },
  storeKeys: 'tg:',
  words: {
    made: 'bot',
    dm: 'your Telegram chat with it',
    dmShort: 'Telegram chat with it',
    noPeople: 'People show up once they write in a group you added the bot to, or once you give them access…',
    about: 'A bot in your private chat (a topic per task) and any groups you add it to.',
    channelMark: '',
  },
  markup: 'markdown',
  pairing: 'bot',
  account: 'bot',
  byNumber: false,
  workspace: false,
  requestsChannel: true,
  setup: (_name, displayName) => `Telegram bot: the person does this in Telegram (their phone or desktop app):
  1. Open @BotFather, send /newbot, pick a name ("${displayName}") and a username ending in "bot".
     BotFather answers with the bot token (123456:ABC...): telegram-bot-token.txt.
  2. In @BotFather: /mybots -> the bot -> Bot Settings -> turn on topics for private chats (threaded mode),
     so each task gets its own topic in the chat with the bot.
  3. They open the bot and press Start (/start): before the channel connects, its getUpdates shows their numeric
     user id (from.id), so you don't ask for it: telegram-owner.txt (the companion skill has the exact steps).
  4. Once it runs, they message it again, and add it to any group it should post in (privacy mode can
     stay on: it sees messages that mention it or reply to it).`,
};

const WHATSAPP: ChatAdapter = {
  id: 'whatsapp',
  name: 'WhatsApp',
  icon: 'M20.5 11.8a8.5 8.5 0 0 1-12.6 7.5L3.5 20.5l1.2-4.2a8.5 8.5 0 1 1 15.8-4.5zM9 8.5c0 3.6 2.9 6.5 6.5 6.5l1-1.6-2-1-1 .9a4.4 4.4 0 0 1-2.8-2.8l.9-1-1-2z',
  qualified: false,
  legacyId: /@/,
  rawId: /^\d{5,20}@(?:s\.whatsapp\.net|lid)$/,
  fileKey: 'wa_id',
  secrets: { owner: '', token: 'whatsapp-gowa.env', required: ['whatsapp-gowa.env'], optional: [] },
  storeKeys: 'wa:',
  words: {
    made: 'bridge',
    dm: 'your "Message yourself" chat',
    dmShort: 'WhatsApp "Message yourself" chat',
    noPeople: 'On WhatsApp it answers only you, so there is nobody to pick.',
    about:
      'Your own number, linked like WhatsApp Web: it answers only you, in your "Message yourself" chat or where you start a message with its word, and writes to someone else only when you tell it to message a contact of yours, as your own number.',
    channelMark: '',
  },
  markup: 'markdown',
  pairing: 'device',
  account: 'self',
  byNumber: true,
  workspace: false,
  requestsChannel: false,
  setup: () => `WhatsApp: nothing to create and no secret to set (agentctl makes its bridge and the bridge's keys).
  It becomes a linked device of the person's own WhatsApp number, so it acts as them: it answers only them, in their
  "Message yourself" chat or in a chat where they start a message with a companion's word (/<companion>), and never
  writes to anyone else. The person links their phone on the hub's Channels page: the channel -> Link WhatsApp, with a
  QR code (scanned in WhatsApp -> Settings -> Linked devices) or a code (on the phone itself).`,
};

const DISCORD: ChatAdapter = {
  id: 'discord',
  name: 'Discord',
  icon: 'M8.5 7.5a13 13 0 0 1 7 0M7 16.5c3 1.4 7 1.4 10 0M9 4.5 7.5 5C5.3 8.2 4.4 11.6 4.5 16.5c1.4 1.3 3 2.2 4.5 2.5l1-2M15 4.5l1.5.5c2.2 3.2 3.1 6.6 3 11.5-1.4 1.3-3 2.2-4.5 2.5l-1-2M9.5 12.5h.01M14.5 12.5h.01',
  qualified: true,
  rawId: /^\d{15,21}$/,
  fileKey: 'discord_attachment',
  secrets: {
    owner: 'discord-owner.txt',
    token: 'discord-bot-token.txt',
    required: ['discord-owner.txt', 'discord-bot-token.txt'],
    optional: [],
  },
  storeKeys: 'dc:',
  words: {
    made: 'bot',
    dm: 'your Discord DM with it',
    dmShort: 'Discord DM with it',
    noPeople: 'People show up once they write where the bot is, or once you give them access…',
    about: 'A bot in your DMs and the server channels you add it to (a thread per task).',
    channelMark: '#',
  },
  markup: 'markdown',
  pairing: 'bot',
  account: 'bot',
  byNumber: false,
  workspace: false,
  requestsChannel: true,
  setup: (_name, displayName) => `Discord bot: the person does this in a browser and in Discord:
  1. discord.com/developers/applications -> New Application ("${displayName}") -> Bot -> Reset Token:
     the bot token: discord-bot-token.txt.
  2. Same page, Bot -> Privileged Gateway Intents: turn on Message Content Intent (without it the bot sees
     no message text outside its mentions and DMs).
  3. OAuth2 -> URL Generator: scope "bot"; permissions View Channels, Send Messages, Send Messages in Threads,
     Create Public Threads, Read Message History, Attach Files, Add Reactions, Embed Links. They open the generated URL and
     add the bot to their server (a DM with the bot needs no invite).
  4. Discord -> Settings -> Advanced -> Developer Mode on, then right-click their own name -> Copy User ID
     (a number like 123456789012345678): discord-owner.txt.
  5. Once it runs, they message it in a DM or tag it in a server channel; each task gets its own thread there.`,
};

// Registry order: the hub lists them so, and legacy rules are tried so (Slack's catch-all last among legacy ones).
export const ADAPTERS: readonly ChatAdapter[] = [SLACK, TELEGRAM, WHATSAPP, DISCORD];

export const CHAT_APPS = ['slack', 'telegram', 'whatsapp', 'discord'] as const;
export type ChatApp = (typeof CHAT_APPS)[number];

const BY_ID = new Map(ADAPTERS.map((a) => [a.id, a]));
const LEGACY_ORDER = [TELEGRAM, WHATSAPP, SLACK]; // most specific bare rule first

export function adapter(app: string): ChatAdapter {
  const a = BY_ID.get(app);
  if (!a) throw new Error(`'${app}' is not a chat app (${CHAT_APPS.join(', ')})`);
  return a;
}

export function isChatApp(app: string): app is ChatApp {
  return BY_ID.has(app);
}

// May a channel of `app` hold several companions: only one that signs in as the owner's own account.
export function sharable(app: string): boolean {
  return adapter(app).account === 'self';
}

// Why these attachments can't be on a channel of `app`, or '': a bot channel holds at most one companion and has no
// trigger words, since its companion is addressed by @mention, a DM or a reply to the bot.
export function accountProblem(
  app: string,
  attach: readonly { companion: string; triggers: readonly string[] }[],
): string {
  const a = adapter(app);
  if (a.account === 'self') return '';
  if (attach.length > 1)
    return `a ${a.name} channel signs in as its own bot, so it holds one companion (${attach.map((x) => x.companion).join(', ')})`;
  if (attach.some((x) => x.triggers.length))
    return `a ${a.name} channel has no trigger words: its companion is addressed by @mention, a DM or a reply to the bot`;
  return '';
}

// "discord:123" for a qualified app; bare ids stay bare for legacy apps.
export function qualify(app: string, raw: string): string {
  return adapter(app).qualified ? `${app}:${raw}` : raw;
}

// The app an id belongs to, or null when no app owns it.
export function appOfId(id: string): ChatApp | null {
  const colon = id.indexOf(':');
  if (colon > 0) {
    const a = BY_ID.get(id.slice(0, colon));
    if (a?.qualified) return a.id as ChatApp;
  }
  for (const a of LEGACY_ORDER) if (a.legacyId?.test(id)) return a.id as ChatApp;
  return null;
}

// The id as its app's API takes it: the prefix off a qualified id, a bare id as is.
export function rawId(id: string): string {
  const app = appOfId(id);
  return app && adapter(app).qualified ? id.slice(app.length + 1) : id;
}

// A companion's id on a channel of the channels service other than its own from before: `<channel id>/<app id>`.
const ON_CHANNEL = /^[a-z][a-z0-9-]{1,40}\//;

// The app's own id, without the channel a companion qualified it with.
export function offChannel(id: string): string {
  return id.replace(ON_CHANNEL, '');
}

// Is this a person's or channel's id in some app (the settings rule's PERSON_ID, per adapter), bare or on a channel?
export function isPersonId(id: string): boolean {
  const own = offChannel(id);
  const app = appOfId(own);
  return app !== null && adapter(app).rawId.test(rawId(own));
}

// The app a message's file came from: the adapter whose fileKey the file carries, else the one with none (Slack).
export function appOfFile(file: Readonly<Record<string, unknown>>): ChatApp {
  const a = ADAPTERS.find((x) => x.fileKey && file[x.fileKey]) ?? ADAPTERS.find((x) => !x.fileKey);
  return (a ?? SLACK).id as ChatApp;
}
