// What a chat app's transport provides (slack.ts, telegram.ts, whatsapp.ts, discord.ts): one interface the rest of the companion
// reaches only through chat/index.ts. Ids are opaque strings, whatever the app:
//   channel  a conversation (Slack channel/DM id; Telegram chat id; WhatsApp chat JID, every one holding an @; Discord
//            "discord:<snowflake>"; Telegram also "guest_<chat>_<conversation>", a guest mention's chat: <chat> is the one it
//            came from)
//   thread   a conversation inside a channel (Slack thread_ts; Telegram a topic or a reply chain's root; WhatsApp a reply
//            chain's root; Discord a thread's id or a reply chain's root); null = the channel itself
//   ts       one message; (channel, ts) identifies it, and ts values compare as numbers that grow with time
//   user     a person (Discord "discord:<snowflake>")
// Sends never throw (post, update, noteOnly, react): they log, return null/false and keep the app's reason for
// lastError(); upload and updateCaption throw instead.
import type { Channel, Field } from '@agentlab/companion-store';
import type { Action, Button, Json, Message, ThreadMessage } from '../shapes.ts';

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

export interface PostOptions {
  md?: string | null;
  note?: string | null;
  buttons?: readonly Button[] | null;
  broadcast?: boolean;
  noteBelow?: boolean;
  previews?: boolean;
  aloud?: string | null; // plain words a WhatsApp call's status message may show too (it otherwise says only how long)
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
  readonly GROUP_DIRECT: boolean; // it can tell whether a group member is an admin, so a group's asks stay in it
  readonly TEAM_GROUPS: boolean; // the owner can name groups where everyone counts as an admin
  readonly GROUP_ACCESS: boolean; // everyone who writes in a group the owner added it to can have access
  readonly GUEST_FILES: boolean; // a guest reply's files are staged in a storage chat the owner names
  readonly AUTO_SETTLE: boolean; // each task's T3 chat can be told to settle itself (any app)
  readonly ROUTE_BY_NAME: boolean; // a new chat's project can be chosen by name only (any app)
  readonly AUTO_REPLY: boolean; // auto-reply: it answers when needed, untagged (config.FEATURES)
  readonly GONE: readonly string[]; // its errors meaning a message is gone or can't be changed

  connect(): Promise<string>;
  workspace(): string;
  checkSetup(): Promise<Problem[]>;
  serve(): Promise<void>;
  close(): Promise<void>;
  connected(): boolean;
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
  findUser(text: string): [string | null, string];
  colleagues(): Person[];
  dmOwner(): string;
  openDm(uid: string): Promise<string>;
  isDm(channel: string): boolean;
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
  // The turn the message (channel, ts) started is over with this final Markdown and outcome (Telegram guest mode rewrites
  // the one reply to the mention with it; nothing elsewhere).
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
  findUpload(channel: string, since: string | number): Promise<string | null>;
  fetch(file: Json, folder: string): Promise<[string, string]>;
  download(files: readonly Json[], folder: string): Promise<string[]>;
  replies(channel: string, thread: string): Promise<ThreadMessage[] | null>;
  keep(channel: string, thread: string): void;
  renameThread(channel: string, thread: string, title: string): Promise<void>; // the task's chat has a new title
  sentAt(msg: ThreadMessage): number;
  threadMessages(channel: string, thread: string, triggerTs: string, since?: string | null): Promise<ThreadMessage[]>;
  transcript(msgs: readonly ThreadMessage[], folder?: string | null): Promise<[string[], string[]]>;
  ask(text: string | null | undefined): string;
  readable(text: string | null | undefined): string;
}

// The features of an app's channel the owner can turn on or off (config.FEATURES, by capability).
export type Features = Field[];
