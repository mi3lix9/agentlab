// A chat app's adapter: one folder per app (slack/, telegram/, whatsapp/, discord/) behind this contract, listed once
// in @agentlab/core's chat-apps registry. Each folder holds its raw link (link.ts: the session, raw receive and raw
// calls), its transport (transport.ts: today's handling, with its defaults), its markup (format.ts) and its fake
// (fake.ts, which the contract suite and the companion's tests drive). A transport never reads a process's config: it
// gets a ChannelContext (who it is, its secrets, files and store) and a ChannelPolicy (the decisions a companion may
// take over: who may give work, the trigger word, the features), so the companion and the channels service run the same
// code. Ids are opaque strings, whatever the app:
//   channel  a conversation (Slack channel/DM id; Telegram chat id; WhatsApp chat JID, every one holding an @; Discord
//            "discord:<snowflake>"; Telegram also "guest_<chat>_<conversation>", a guest mention's chat: <chat> is the one it
//            came from)
//   thread   a conversation inside a channel (Slack thread_ts; Telegram a topic or a reply chain's root; WhatsApp a reply
//            chain's root; Discord a thread's id or a reply chain's root); null = the channel itself
//   ts       one message; (channel, ts) identifies it, and ts values compare as numbers that grow with time
//   user     a person (Discord "discord:<snowflake>")
// Sends never throw (post, update, noteOnly, react): they log, return null/false and keep the app's reason for
// lastError(); upload and updateCaption throw instead.
import type { ChatApp } from '@agentlab/core/chat-apps';
import type { Channel, Field, WhatsappLink } from '../companion/index.ts';
import type { Logger } from '../log/index.ts';
import type { Secret } from './secret.ts';

export type Json = Record<string, unknown>;

// The kinds of conversation a new message can start in; the rest of the context table (context.ts) is about replies.
export type ConversationKind = 'self' | 'dm' | 'person' | 'group';

export type Style = 'primary' | 'danger' | null;
export type Button = readonly [action: string, label: string, value: string, style: Style];

// A message someone sent, as the transport hands it to the message handler.
export interface Message {
  channel: string;
  ts: string;
  thread: string | null;
  user: string | null;
  text: string; // readable, without the mention that addressed the bot
  raw_text: string; // as the app sent it
  files: Json[];
  mentioned: boolean;
  dm: boolean;
  bot: boolean;
  native: Json | null; // the transport's own event, read only by Slack-only code
  reply?: boolean | undefined; // a contact's answer to a message the owner had it send (WhatsApp): never a call, linked to its task or dropped
}

// A button press.
export interface Action {
  action: string;
  value: string;
  user: string;
  channel: string;
  ts: string; // the message holding the button
  thread: string | null;
  approval?: string | undefined; // the person's own press of a watch's button, signed by their channels service
  unsigned?: string | undefined; // why that press carries no approval (the service's key isn't installed)
}

// A message read back from the app, anyone's, the bot's own too.
export interface ThreadMessage {
  ts: string;
  user: string;
  name: string;
  text: string;
  raw_text: string;
  files: Json[];
  bot: boolean;
  me: boolean;
  mentioned: boolean;
  edited: boolean;
  deleted: boolean;
  notice: boolean;
  native: Json | null;
  at?: number; // epoch ms
  quoted?: boolean; // its own message that the call replies to (WhatsApp)
  replied?: boolean; // someone's message (not its own) that the call replies to (WhatsApp)
}

export type Problem = readonly [what: string, fix: string];
export type OnAction = (a: Action) => Promise<void> | void;
export type OnMessage = (m: Message) => Promise<void> | void;
export type OnChange = (channel: string, ts: string) => void;
export type Matcher = string | RegExp;

export interface Person {
  id: string;
  name: string;
  avatar: string;
}

// One person the owner could write to, as the app lists them: what the people list matches across apps. `aliases` are
// the person's other ids in this app (WhatsApp's number and its @lid twin are one person).
export interface AddressEntry {
  id: string;
  name: string;
  phone: string; // as the app wrote it; '' when it gives none
  email: string; // '' when it gives none
  handle: string; // their @username; '' when they have none
  aliases: string[];
}

export interface PostOptions {
  md?: string | null;
  note?: string | null;
  buttons?: readonly Button[] | null;
  broadcast?: boolean;
  noteBelow?: boolean;
  previews?: boolean;
  color?: string | null; // '#rrggbb': the message as a card with a bar in this colour, where the app has such cards (Slack)
  aloud?: string | null; // plain words a WhatsApp call's status message may show too (it otherwise says only how long)
  firstPiece?: boolean; // an update of the message that carries a longer text's first part (a card): rewrite just that part
}

export interface Transport {
  readonly APP: 'Slack' | 'Telegram' | 'WhatsApp' | 'Discord';
  readonly ACTS_AS_OWNER: boolean; // can read as the owner (Slack user token)
  readonly HISTORY: boolean; // can fetch a thread's earlier messages
  readonly KNOWS_DELETIONS: boolean;
  readonly PUBLIC_BOT: boolean; // anyone can find the bot and write to it
  readonly TOPICS: boolean; // a private chat's topics are tasks' threads
  readonly GROUP_TOPICS: boolean; // a group's topics can be tasks' threads (config.FEATURES group_topics)
  readonly OWN_ACCOUNT: boolean; // it is the owner's own account (WhatsApp)
  readonly REPLIES_ONLY: boolean; // only the trigger word or a reply to its message reaches it
  readonly TRIGGER: boolean; // the owner picks the word that calls it
  readonly NATIVE: boolean; // in groups it can answer like a member: no footers, mentions (config.FEATURES)
  readonly SIGNS: boolean; // it starts every message with its writer's name (writer.ts), the app showing no sender
  readonly GROUP_DIRECT: boolean; // it can tell whether a group member is an admin, so a group's asks stay in it
  readonly TEAM_GROUPS: boolean; // the owner can name groups where everyone counts as an admin
  readonly GROUP_ACCESS: boolean; // everyone who writes in a group the owner added it to can have access
  readonly GUEST_FILES: boolean; // a guest reply's files are staged in a storage chat the owner names
  readonly AUTO_SETTLE: boolean; // each task's T3 chat can be told to settle itself (any app)
  readonly ROUTE_BY_NAME: boolean; // a new chat's project can be chosen by name only (any app)
  readonly GONE: readonly string[]; // its errors meaning a message is gone or can't be changed

  connect(): Promise<string>;
  workspace(): string;
  checkSetup(): Promise<Problem[]>;
  serve(): Promise<void>; // starts serving: resolves once started (Slack, WhatsApp, Discord) or when it ends (Telegram)
  close(): Promise<void>;
  connected(): boolean; // the connection's state: what tells a running transport from a dropped one
  paired(): boolean;
  pairingDetail(): string;
  connectionError(): string;
  onMessage(handler: OnMessage): void;
  onAction(matcher: Matcher, handler: OnAction): void;
  onChange(fn: OnChange): void;
  replay(channel: string): Promise<void>;

  botUser(): string;
  name(uid: string): string;
  avatar(uid: string): string;
  mention(uid: string): string;
  // [user id, ''] for a name, handle, mention or id; of several of one name the one of `prefer` (the people a task is
  // about) when exactly one; else [null, why], listing each match by id and what tells them apart.
  findUser(text: string, prefer?: readonly string[]): [string | null, string];
  userByEmail(email: string): Promise<[string | null, string]>; // [user id, ''] or [null, why]: where the app can't, it says so
  colleagues(): Person[];
  // Everyone the owner could write to in this app, with what it knows of each, for the people list; [] where the app
  // can't say yet (not connected, a list not read yet).
  addressBook(): AddressEntry[];
  dmOwner(): string;
  openDm(uid: string): Promise<string>;
  isDm(channel: string): boolean;
  contextKind(channel: string): ConversationKind; // which row of the context table a new message there reads
  nameForAgent(uid: string): string; // a person's name for the agent: never a phone number
  isAdmin(channel: string, user: string): Promise<boolean>; // an admin of the group (true where the app can't tell)
  accessIn(channel: string, user: string): boolean; // may give work in this group without being on the access list
  isGuest(channel: string): boolean; // a chat the app only answers in as a guest (Telegram guest mode; false elsewhere)
  guestPrivate(channel: string): boolean; // a guest chat from a private chat between two people (false elsewhere)
  guestClosed(channel: string): void; // a guest conversation moved elsewhere: its chat's next mention starts a new one
  channels(): Channel[];
  forgetChannels(): void | Promise<void>; // settled once the channels were read again
  channelName(channel: string): string;
  channelRef(channel: string): string;
  via(channel: string): string; // '' for the default wording
  botIn(channel: string): boolean | Promise<boolean>;
  link(channel: string, ts: string): string;
  permalink(channel: string, ts: string): string;
  // The message a link of this app points to: [its channel, its ts, the ts of the thread it is in (its own when it has
  // none)]; null for any other text (another app's link, another workspace's, an app with no message links).
  messageAt(link: string): [channel: string, ts: string, thread: string] | null;
  threadFor(channel: string, ts: string, title: string): Promise<string>;
  startThread(
    channel: string,
    title: string,
    text: string,
    opts?: Omit<PostOptions, 'broadcast' | 'noteBelow' | 'previews'>,
  ): Promise<[string | null, string | null]>;

  post(channel: string, thread: string | null, text: string, opts?: PostOptions): Promise<string | null>;
  lastError(): string;
  update(
    channel: string,
    ts: string,
    text: string,
    opts?: Omit<PostOptions, 'broadcast' | 'noteBelow' | 'previews'>,
  ): Promise<boolean>;
  endLine(channel: string, ts: string, text: string, note: string, waiting: boolean, inT3: boolean): Promise<void>;
  noteOnly(channel: string, thread: string | null, line: string): Promise<string | null>;
  // The turn the message (channel, ts) started is over with this outcome, and `md`, a line the companion wrote (never the
  // agent's words; '' for none): Telegram guest mode closes the one reply to the mention with it; nothing elsewhere.
  turnEnded(channel: string, ts: string, md: string, outcome: string): Promise<void>;
  react(channel: string, ts: string, emoji: string, remove?: boolean): Promise<void>;
  reactDone(channel: string, ts: string): Promise<void>; // a finished ask's mark: the 👀 taken off, or a mark of its own
  // The apps that show a thinking line as a status of their own ask which task still shows each (wiring.ts).
  watchLines(showing: (ts: string) => { thread: string | null } | null): void;
  delete(channel: string, ts: string): Promise<boolean>;
  upload(
    channel: string,
    thread: string | null,
    paths: string[],
    comment?: string | null,
    find?: boolean,
  ): Promise<string | null>;
  updateCaption(channel: string, ts: string, md: string): Promise<void>;
  // The newest message with files the bot sent after `since`: a message's ts (a string, the app's own id) or a time
  // (a number, epoch ms).
  findUpload(channel: string, since: string | number): Promise<string | null>;
  fetchFile(file: Json, folder: string): Promise<[string, string]>;
  // A file the agent saw in a search or history result (its id or link) into <folder>, only when the owner is in the
  // conversation it was shared in: [path here, ''], else ['', why not].
  fetchRef(ref: string, folder: string): Promise<[string, string]>;
  download(files: readonly Json[], folder: string): Promise<string[]>;
  replies(channel: string, thread: string): Promise<ThreadMessage[] | null>;
  keep(channel: string, thread: string): void;
  renameThread(channel: string, thread: string, title: string): Promise<void>; // the task's chat has a new title
  sentAt(msg: ThreadMessage): number; // epoch ms; 0 when unknown
  threadMessages(channel: string, thread: string, triggerTs: string, since?: string | null): Promise<ThreadMessage[]>;
  transcript(msgs: readonly ThreadMessage[], folder?: string | null): Promise<[string[], string[]]>;
  ask(text: string | null | undefined): string;
  readable(text: string | null | undefined): string;
}

// The features of an app's channel the owner can turn on or off (config.FEATURES, by capability).
export type Features = Field[];

// Where a transport keeps what it must remember (its rows carry the adapter's storeKeys prefix), and what it reports.
export interface ChannelStore {
  storeAll(): Record<string, unknown>;
  storePut(values: Readonly<Record<string, unknown>>): void;
  storeDelete(keys: readonly string[]): void;
  event(kind: string, title: string, opts?: { detail?: unknown; ok?: boolean }): void;
  whatsappLink(link: WhatsappLink | null): void; // a WhatsApp link's QR or code while the person links it
}

// The decisions about how a channel is handled that its user may take over (the companion's settings and code today;
// in the channels service the attachment's settings, then a companion's hooks). Every one has a working default.
export interface ChannelPolicy {
  owner(): string; // the owner's user id here ('' on WhatsApp until they link it)
  learnOwner(uid: string): void; // the owner is whoever linked their account (WhatsApp)
  hasAccess(uid: string | null | undefined): boolean; // the owner, or someone they gave access to
  accessList(): string[];
  giveAccess(uid: string, on: boolean): boolean; // false when it already was so
  dryRun(): boolean; // nothing goes to anyone but the owner
  feature(key: string): unknown; // a feature's value (FEATURES), checked, else its default
  replaceChannel(old: string, next: string): string[]; // settings naming `old` now name `next` (a group's new id)
  guestHoldMs(): number; // ms a Telegram guest query is held for the answer itself
  triggers(): string[]; // the words that call it on a shared channel, one per attachment ([] : its own alone)
}

// Where the host that runs a transport put the app's other end: a sidecar's address (WhatsApp's GOWA) and who serves
// the webhook it posts to ('own': the transport listens itself; 'host': the host routes it to webhook()).
export interface Connection {
  base?: string;
  webhook?: 'own' | 'host';
}

// A transport whose app posts its events to a webhook (WhatsApp's GOWA): what the host hands it when it serves it.
export interface WebhookTransport extends Transport {
  webhook(req: Request): Promise<Response>;
}

// A transport whose app has a raw API a companion's app-only features call (Slack's Web API), as the bot or as the
// owner (a read-only token of theirs).
export interface ApiTransport extends Transport {
  api(method: string, args: Json, owner: boolean): Promise<Json>;
}

// A transport the person links to their own account (WhatsApp): a QR code, or a code for their phone number.
export interface LinkingTransport extends Transport {
  linkDevice(phone?: string): Promise<void>;
}

export function hasWebhook(t: Transport): t is WebhookTransport {
  return typeof (t as Partial<WebhookTransport>).webhook === 'function';
}

export function hasApi(t: Transport): t is ApiTransport {
  return typeof (t as Partial<ApiTransport>).api === 'function';
}

export function canLink(t: Transport): t is LinkingTransport {
  return typeof (t as Partial<LinkingTransport>).linkDevice === 'function';
}

// Who a transport is and what it may use.
export interface ChannelContext {
  app: ChatApp;
  id: string; // whose connection: the GOWA device name, the default trigger word (/<id>)
  name: string; // the name it signs and introduces itself with
  log: Logger;
  secret: Secret;
  files: string; // where downloads are saved, as mounted here
  agentFiles: string; // the same folder as the agent sees it
  store: ChannelStore;
  policy: ChannelPolicy;
  connection?: Connection; // none: the app's defaults (the companion's own stack)
}

// One chat app: what @agentlab/core's registry names, made runnable.
export interface ChannelAdapter {
  readonly app: ChatApp;
  readonly storeKeys: string; // the prefix of every row its transport keeps ('tg:'); '' when it keeps none
  transport(ctx: ChannelContext): Transport;
}
