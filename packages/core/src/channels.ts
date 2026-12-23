// Channels <-> companions: a person's channels service (the channels feature) owns their chat-app connections and serves the
// companions attached to them. Inbound events go to a queue per companion, outbound sends to a queue per channel and
// companion, reads are HTTP calls; a companion may take over parts of the handling with hooks it serves itself. Served
// by the channels service, except `hooks`, which a companion serves.
import { badTrigger, CHANNEL_STATES, MAX_TRIGGERS, TOO_MANY_TRIGGERS, TRIGGER } from './channel-rules.ts';
import { accountProblem, CHAT_APPS, type ChatApp } from './chat-apps.ts';
import { EpochMs } from './hub-parts.ts';
import { ChannelIdText, CompanionName } from './ids.ts';
import { z } from 'zod';
import { call, Done } from './rpc.ts';

export {
  canPause,
  canResume,
  CHANNEL_STATES,
  DOWN_AFTER_MS,
  isDownish,
  isHeld,
  MAX_TRIGGERS,
  TRIGGER,
  triggerProblem,
} from './channel-rules.ts';

export const CHANNELS_PORT = 8794; // queries and control, on the person's channels network
export const WEBHOOK_PORT = 8791; // GOWA's webhook, on each WhatsApp channel's own network
export const HOOKS_VERSION = 1; // a companion's hooks answer for this version, or are not called
export const GOWA_PORT = 3000; // each WhatsApp channel's GOWA, on that channel's own network
export const CHANNELS_UID = 10003; // the service's user, who owns the channels' secrets (gate 10001, Docket 10002)

// Each WhatsApp channel's GOWA container, as the service reaches it (agentctl renders it under this name).
export function gowaHost(channel: string): string {
  return `gowa-${channel}`;
}

// A channel's id: cluster-unique, a companion name's rules (leafy-slack, work-whatsapp).
export const ChannelId = ChannelIdText;
export { CompanionName };
export const Trigger = z.string().regex(TRIGGER, { error: (issue) => badTrigger(String(issue.input)) });
export const Triggers = z.array(Trigger).max(MAX_TRIGGERS, TOO_MANY_TRIGGERS);

// --- the lifecycle (the channels feature) -----------------------------------------------------------------

export const ChannelState = z.enum(CHANNEL_STATES);
export type ChannelState = z.infer<typeof ChannelState>;

export const FAIL_REASONS = ['token_revoked', 'banned', 'locked', 'intents_missing', 'retries_exhausted'] as const;
export const FailReason = z.enum(FAIL_REASONS);
export type FailReason = z.infer<typeof FailReason>;

// --- channels and their attachments ---------------------------------------------------------------------------------

// A companion attached to a channel, with its own settings there: on a shared channel each companion has its own
// trigger words and access list, and the channel's default (at most one) gets what addresses nobody.
export const Attachment = z.strictObject({
  companion: CompanionName,
  name: z.string().min(1).max(60), // how its messages are signed where the app shows no sender (WhatsApp)
  default: z.boolean(),
  triggers: z.array(Trigger).max(MAX_TRIGGERS), // [] : `/<companion>`
  access: z.array(z.string().min(1)).max(500), // besides the owner, who may give it work here
  hooks: z.url().nullable(), // its hooks' base URL, null for none (the defaults alone)
});
export type Attachment = z.infer<typeof Attachment>;

export const Channel = z.strictObject({
  id: ChannelId,
  app: z.enum(CHAT_APPS),
  owner: z.string().min(1), // the person (person() slug)
  label: z.string().max(80),
  attach: z.array(Attachment).max(20),
});
export type Channel = z.infer<typeof Channel>;

// An attachment's trigger words: its own, or `/<companion>`.
export function triggersOf(a: Attachment): string[] {
  return a.triggers.length ? a.triggers : [`/${a.companion}`];
}

// Why these attachments can't share one channel of `app`, or '': a second companion or a trigger word on a bot
// channel, two triggers (or names) one message could match both of, a companion attached twice, or two defaults. The
// service checks it when attachments are applied (so routing never has to choose), and agentctl and the hub before
// they ask for one.
export function collision(app: ChatApp, attach: readonly Attachment[]): string {
  const account = accountProblem(app, attach);
  if (account) return account;
  const words = new Map<string, string>();
  const companions = new Set<string>();
  let defaults = 0;
  for (const a of attach) {
    if (companions.has(a.companion)) return `${a.companion} is attached twice`;
    companions.add(a.companion);
    if (a.default) defaults++;
    for (const w of [...triggersOf(a), `@${a.name}`]) {
      const key = w.toLowerCase();
      const other = words.get(key);
      if (other && other !== a.companion) return `${w} would address both ${other} and ${a.companion}`;
      words.set(key, a.companion);
    }
  }
  return defaults > 1 ? 'a channel has at most one default companion' : '';
}

export const WHATSAPP_LINK_STATES = ['qr', 'code', 'failed'] as const;
export const WhatsappLink = z.strictObject({
  state: z.enum(WHATSAPP_LINK_STATES),
  qr: z.string().optional(),
  code: z.string().optional(),
  expires: EpochMs.optional(),
  error: z.string().optional(),
  at: EpochMs.optional(),
});
export type WhatsappLink = z.infer<typeof WhatsappLink>;

// What the owner set for a companion on one channel's attachment: whether that app is where what belongs to no
// conversation reaches them (home, one app a companion), whether the companion is turned off there, and the values they
// gave its features there (by feature key, as given: each is read against its field, else its default applies).
export const ChannelSetting = z.strictObject({
  channel: ChannelId,
  companion: CompanionName,
  app: z.enum(CHAT_APPS),
  home: z.boolean(),
  paused: z.boolean(),
  features: z.record(z.string(), z.unknown()).default({}),
});
export type ChannelSetting = z.infer<typeof ChannelSetting>;

// What anyone allowed to see a channel sees; admins see app, state and reason only (the hub cuts the rest).
export const ChannelStatus = z.strictObject({
  id: ChannelId,
  app: z.enum(CHAT_APPS),
  state: ChannelState,
  reason: FailReason.nullable(), // set in `failed` only
  retries: z.number().int().min(0),
  attached: z.array(CompanionName),
  detail: z.string(), // the transport's own words on its connection: what pairing waits for, why it is offline
  link: WhatsappLink.nullable(), // a WhatsApp channel's QR or pairing code while the person links it
  sinceMs: z.number().int().min(0).default(0), // when it entered this state (since the service started, at the earliest)
  graceUntilMs: z.number().int().min(0).default(0), // an offline, failed or removed channel shows as connecting until then
  workspace: z.string().default(''), // the app's own address of the account (the Slack workspace, https://t.me/<bot>)
  features: z.array(z.string()).default([]), // the keys of the features its app offers now (the transport's capabilities)
});
export type ChannelStatus = z.infer<typeof ChannelStatus>;

// --- lookups: a transport's sync answers, kept by the companion's RemoteTransport -----------------------------------
// The Transport contract answers some calls at once (a person's name, whether a chat is a DM, a message's link). The
// service answers them from the real transport ahead of time: for everything an inbound event names, everything a
// query or a send returns, and the whole directory on connect; a call it never answered is asked for (lookup).

export const LOOKUPS = [
  'name',
  'avatar',
  'mention',
  'findUser',
  'isDm',
  'contextKind',
  'nameForAgent',
  'channelName',
  'channelRef',
  'via',
  'isGuest',
  'guestPrivate',
  'accessIn',
  'link',
  'permalink',
  'messageAt',
  'readable',
  'ask',
] as const;
export const LookupFn = z.enum(LOOKUPS);
export type LookupFn = z.infer<typeof LookupFn>;
export const LookupCall = z.tuple([LookupFn], z.string());
export type LookupCall = z.infer<typeof LookupCall>;
export const Lookup = z.tuple([z.string(), z.unknown()]); // [lookupKey(call), the transport's answer]
export type Lookup = z.infer<typeof Lookup>;

export function lookupKey(call: readonly [LookupFn, ...string[]]): string {
  return call.join('\u0001');
}

export const Person = z.strictObject({ id: z.string(), name: z.string(), avatar: z.string() });
export const Conversation = z.strictObject({ id: z.string(), name: z.string(), member: z.boolean() });

// The transport's capability flags (contract.ts Transport), as the companion's RemoteTransport repeats them.
export const Flags = z.strictObject({
  APP: z.enum(['Slack', 'Telegram', 'WhatsApp', 'Discord']),
  ACTS_AS_OWNER: z.boolean(),
  HISTORY: z.boolean(),
  KNOWS_DELETIONS: z.boolean(),
  PUBLIC_BOT: z.boolean(),
  TOPICS: z.boolean(),
  GROUP_TOPICS: z.boolean(),
  OWN_ACCOUNT: z.boolean(),
  REPLIES_ONLY: z.boolean(),
  TRIGGER: z.boolean(),
  NATIVE: z.boolean(),
  SIGNS: z.boolean(),
  GROUP_DIRECT: z.boolean(),
  TEAM_GROUPS: z.boolean(),
  GROUP_ACCESS: z.boolean(),
  GUEST_FILES: z.boolean(),
  AUTO_SETTLE: z.boolean(),
  ROUTE_BY_NAME: z.boolean(),
  GONE: z.array(z.string()),
});
export type Flags = z.infer<typeof Flags>;

// Who and what a channel knows now: sent on connect, whenever it changes, and asked for (directory query).
export const Directory = z.strictObject({
  flags: Flags,
  workspace: z.string(),
  botUser: z.string(),
  owner: z.string(), // the owner's id on the app ('' on WhatsApp until they link it)
  dmOwner: z.string(),
  connected: z.boolean(),
  paired: z.boolean(),
  pairingDetail: z.string(),
  connectionError: z.string(),
  colleagues: z.array(Person),
  conversations: z.array(Conversation),
  lookups: z.array(Lookup),
});
export type Directory = z.infer<typeof Directory>;

// --- inbound: queue `channel-in.<companion>`, job id `<channel>.<app event id>` --------------------------------------

export const Button = z.tuple([z.string(), z.string(), z.string(), z.enum(['primary', 'danger']).nullable()]);
const Json = z.record(z.string(), z.unknown());

export const InMessage = z.strictObject({
  channel: z.string(),
  ts: z.string(),
  thread: z.string().nullable(),
  user: z.string().nullable(),
  text: z.string(),
  raw_text: z.string(),
  files: z.array(Json),
  mentioned: z.boolean(),
  dm: z.boolean(),
  bot: z.boolean(),
  native: Json.nullable(),
  reply: z.boolean().optional(),
});

export const InAction = z.strictObject({
  action: z.string(),
  value: z.string(),
  user: z.string(),
  channel: z.string(),
  ts: z.string(),
  thread: z.string().nullable(),
  approval: z.string().max(2000).optional(), // the person's own press of a watch's button, signed (approval.ts)
  unsigned: z.string().max(200).optional(), // why such a press carries no approval (its key isn't installed)
});

const Lookups = z.array(Lookup).default([]); // the sync answers for what the event names

export const Inbound = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('message'), channel: ChannelId, message: InMessage, lookups: Lookups }),
  z.strictObject({ kind: z.literal('action'), channel: ChannelId, action: InAction, lookups: Lookups }),
  z.strictObject({
    kind: z.literal('change'),
    channel: ChannelId,
    conversation: z.string(),
    ts: z.string(),
    lookups: Lookups,
  }),
  z.strictObject({ kind: z.literal('status'), channel: ChannelId, status: ChannelStatus }),
  z.strictObject({ kind: z.literal('directory'), channel: ChannelId, directory: Directory }),
  // the owner gave `user` access (or took it back) in the chat itself (WhatsApp's /allow): the companion keeps it
  z.strictObject({ kind: z.literal('grant'), channel: ChannelId, user: z.string(), on: z.boolean() }),
  // the owner made this channel's app home for the companion, or turned it off or on (see ChannelSetting)
  z.strictObject({
    kind: z.literal('setting'),
    channel: ChannelId,
    home: z.boolean(),
    paused: z.boolean(),
    features: z.record(z.string(), z.unknown()).default({}),
  }),
]);
export type Inbound = z.infer<typeof Inbound>;

export const inboundQueue = (companion: string): string => `channel-in.${companion}`;
// a queue per channel and companion: who sent a job is the queue it is on, which only that companion's Valkey user
// may write
export const outboundQueue = (channel: string, companion: string): string => `channel-out.${channel}.${companion}`;
// The Valkey users of a person's channels queue: the service's (every key) and each companion's (its own queues only).
export const SERVICE_QUEUE_USER = 'channels';
export const companionQueueUser = (companion: string): string => `companion-${companion}`;
export const INBOUND_JOB = 'inbound';
export const OUTBOUND_JOB = 'send';
// a channel that is down for a while: its queued sends wait, up to ~an hour of tries
export const OUTBOUND_TRIES = { attempts: 12, backoff: { type: 'exponential', delay: 5_000 } } as const;

// BullMQ job ids may not hold ':': an app id that does (Discord's, WhatsApp's chat JIDs) is kept readable without it.
export function jobKey(...parts: readonly string[]): string {
  return parts.map((p) => p.replaceAll(':', '_')).join('.');
}

// --- outbound: queue `channel-out.<channel>.<companion>`, job id `<key>` (a retry never sends twice) -----------------

// The Slack Web API writes a companion's Slack-only features make through its channel (the bot's token only).
export const SLACK_WRITES = ['chat.postMessage', 'chat.update', 'files.uploadV2'] as const;

const Look = z.strictObject({
  md: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
  buttons: z.array(Button).nullable().optional(),
  aloud: z.string().nullable().optional(),
  firstPiece: z.boolean().optional(),
  color: z.string().nullable().optional(),
});

export const Send = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('post'),
    conversation: z.string(),
    thread: z.string().nullable(),
    text: z.string(),
    look: Look.extend({ broadcast: z.boolean().optional(), noteBelow: z.boolean().optional() }).optional(),
  }),
  z.strictObject({
    op: z.literal('update'),
    conversation: z.string(),
    ts: z.string(),
    text: z.string(),
    look: Look.optional(),
  }),
  z.strictObject({
    op: z.literal('noteOnly'),
    conversation: z.string(),
    thread: z.string().nullable(),
    line: z.string(),
  }),
  z.strictObject({
    op: z.literal('react'),
    conversation: z.string(),
    ts: z.string(),
    emoji: z.string(),
    remove: z.boolean().optional(),
  }),
  z.strictObject({ op: z.literal('delete'), conversation: z.string(), ts: z.string() }),
  z.strictObject({
    op: z.literal('startThread'),
    conversation: z.string(),
    title: z.string(),
    text: z.string(),
    look: Look.optional(),
  }),
  z.strictObject({
    op: z.literal('upload'),
    conversation: z.string(),
    thread: z.string().nullable(),
    files: z.array(z.string().min(1)).min(1), // paths in the companion's spool folder, relative to it
    comment: z.string().nullable(),
    find: z.boolean().optional(), // look for the upload's message afterwards where the app doesn't say it
  }),
  z.strictObject({ op: z.literal('updateCaption'), conversation: z.string(), ts: z.string(), md: z.string() }),
  z.strictObject({ op: z.literal('renameThread'), conversation: z.string(), thread: z.string(), title: z.string() }),
  z.strictObject({
    op: z.literal('turnEnded'),
    conversation: z.string(),
    ts: z.string(),
    md: z.string(),
    outcome: z.string(),
  }),
  z.strictObject({
    op: z.literal('endLine'),
    conversation: z.string(),
    ts: z.string(),
    text: z.string(),
    note: z.string(),
    waiting: z.boolean(),
    inT3: z.boolean(),
  }),
  z.strictObject({ op: z.literal('reactDone'), conversation: z.string(), ts: z.string() }),
  z.strictObject({ op: z.literal('keep'), conversation: z.string(), thread: z.string() }),
  z.strictObject({ op: z.literal('guestClosed'), conversation: z.string() }),
  // the thinking lines (by ts) the companion's tasks still show, for apps that show one as a status of their own
  z.strictObject({
    op: z.literal('lines'),
    conversation: z.literal(''),
    shown: z.array(z.tuple([z.string(), z.string().nullable()])).max(500),
  }),
  // a Slack Web API write the companion's Slack-only features make (SLACK_WRITES), into `conversation` only; a
  // files.uploadV2's file_uploads name files in its spool folder
  z.strictObject({
    op: z.literal('slackApi'),
    conversation: z.string(),
    method: z.enum(SLACK_WRITES),
    args: Json,
  }),
]);
export type Send = z.infer<typeof Send>;

// The Slack Web API calls a companion may make through its channel, and as whom: reads with the bot's token or the
// owner's (their user token, read-only), writes with the bot's only, as outbound sends the floor checks.
export const SLACK_READS = [
  'auth.test',
  'conversations.history',
  'conversations.info',
  'conversations.list',
  'conversations.open',
  'conversations.replies',
  'files.info',
  'search.messages',
  'team.info',
  'users.info',
  'users.list',
] as const;

export const Outbound = z.strictObject({ send: Send }); // its sender is its queue (outboundQueue)
export type Outbound = z.infer<typeof Outbound>;

// A send's result: the message's ts (and a started thread's), or why it was refused; a send never throws. A Slack API
// write gives the API's answer too.
export const Sent = z.strictObject({
  ts: z.string().nullable(),
  thread: z.string().nullable(),
  refused: z.string().nullable(),
  answer: Json.nullable().optional(),
  lookups: z.array(Lookup).optional(),
});
export type Sent = z.infer<typeof Sent>;

// --- queries (HTTP, a companion's key as its bearer token) -------------------------------------------------------

export const Query = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('replies'), conversation: z.string(), thread: z.string() }),
  z.strictObject({
    op: z.literal('threadMessages'),
    conversation: z.string(),
    thread: z.string(),
    triggerTs: z.string(),
    since: z.string().nullable(),
  }),
  z.strictObject({ op: z.literal('download'), files: z.array(Json), folder: z.string() }),
  z.strictObject({ op: z.literal('isAdmin'), conversation: z.string(), user: z.string() }),
  z.strictObject({ op: z.literal('botIn'), conversation: z.string() }),
  z.strictObject({ op: z.literal('openDm'), user: z.string() }),
  z.strictObject({ op: z.literal('userByEmail'), email: z.string().min(3).max(320) }),
  // since: a message's ts (a string) or a time (a number, epoch ms)
  z.strictObject({ op: z.literal('findUpload'), conversation: z.string(), since: z.union([z.string(), z.number()]) }),
  z.strictObject({ op: z.literal('lookup'), calls: z.array(LookupCall).max(200) }),
  z.strictObject({ op: z.literal('directory') }),
  z.strictObject({ op: z.literal('transcript'), msgs: z.array(Json), folder: z.string().nullable() }),
  z.strictObject({ op: z.literal('fetch'), file: Json, folder: z.string() }),
  z.strictObject({ op: z.literal('fetchRef'), ref: z.string().min(1).max(500), folder: z.string() }),
  z.strictObject({ op: z.literal('checkSetup') }),
  z.strictObject({ op: z.literal('replay'), conversation: z.string() }),
  z.strictObject({ op: z.literal('forgetChannels') }),
  z.strictObject({ op: z.literal('threadFor'), conversation: z.string(), ts: z.string(), title: z.string() }),
  z.strictObject({ op: z.literal('slackApi'), method: z.enum(SLACK_READS), args: Json, owner: z.boolean() }),
]);
export type Query = z.infer<typeof Query>;

// What a companion decides about who may use a channel through it, pushed whenever it changes (its settings): the
// transport reads the default (else sole) attached companion's dry run, and everyone's access lists. The features it
// reads are the owner's, on the attachment (ChannelSetting).
export const Policy = z.strictObject({
  access: z.array(z.string().min(1)).max(2000),
  dryRun: z.boolean(),
});
export type Policy = z.infer<typeof Policy>;

// --- hooks: a companion's own handling, called by the channels service ---------------------------------------------
// Opt-in, per concern. Each call has HOOK_TIMEOUT_MS; a hook that is missing, slow, throws, answers another version or
// breaks the schema counts as not there, and the default decides. No hook can loosen the safety floor (floor.ts).

export const HOOK_TIMEOUT_MS = 2_000;
export const HOOKS = ['canGiveWork', 'isTriggered', 'route', 'onInbound', 'render', 'beforeSend'] as const;
export const HookName = z.enum(HOOKS);
export type HookName = z.infer<typeof HookName>;

export const HookAsk = z.discriminatedUnion('hook', [
  // may this person give it work here (default: the owner and the attachment's access list)
  z.strictObject({ hook: z.literal('canGiveWork'), channel: ChannelId, user: z.string(), conversation: z.string() }),
  // is this message addressed to it (default: one of its trigger words, or its name mentioned)
  z.strictObject({ hook: z.literal('isTriggered'), channel: ChannelId, message: InMessage }),
  // which companion takes a message on a shared channel; the default's answer is given ('' : nobody)
  z.strictObject({ hook: z.literal('route'), channel: ChannelId, message: InMessage, fallback: z.string() }),
  // a message about to be queued for it: keep (possibly changed) or drop
  z.strictObject({ hook: z.literal('onInbound'), channel: ChannelId, message: InMessage }),
  // Markdown about to be sent: the text to send instead
  z.strictObject({ hook: z.literal('render'), channel: ChannelId, conversation: z.string(), md: z.string() }),
  // a send about to go out: send it (possibly changed) or refuse with a reason
  z.strictObject({ hook: z.literal('beforeSend'), channel: ChannelId, send: Send }),
]);
export type HookAsk = z.infer<typeof HookAsk>;

export const HookAnswer = z.discriminatedUnion('hook', [
  z.strictObject({ hook: z.literal('canGiveWork'), allow: z.boolean() }),
  z.strictObject({ hook: z.literal('isTriggered'), triggered: z.boolean() }),
  z.strictObject({ hook: z.literal('route'), companion: z.string() }),
  z.strictObject({ hook: z.literal('onInbound'), message: InMessage.nullable() }),
  z.strictObject({ hook: z.literal('render'), text: z.string() }),
  z.strictObject({ hook: z.literal('beforeSend'), send: Send.nullable(), refused: z.string().nullable() }),
]);
export type HookAnswer = z.infer<typeof HookAnswer>;

export const hooks = {
  // the hooks it serves; any other is never called
  which: call({
    method: 'GET',
    path: '/channel-hooks',
    input: z.object({}),
    output: z.strictObject({ version: z.number().int(), hooks: z.array(HookName) }),
  }),
  ask: call({
    method: 'POST',
    path: '/channel-hooks/ask',
    input: z.strictObject({ version: z.literal(HOOKS_VERSION), ask: HookAsk }),
    output: HookAnswer,
  }),
} as const;

// --- the service's API ------------------------------------------------------------------------------------------

export const channels = {
  // every channel of the person and its state (the control key), or the attached ones (a companion's key)
  list: call({ method: 'GET', path: '/api/channels', input: z.object({}), output: z.array(ChannelStatus) }),
  // a read through a channel the caller is attached to
  query: call({
    method: 'POST',
    path: '/api/channels/query',
    input: z.strictObject({ channel: ChannelId, query: Query }),
    output: z.strictObject({ result: z.unknown(), lookups: z.array(Lookup) }),
  }),
  // a companion's key: its policy for a channel it is attached to
  policy: call({
    method: 'POST',
    path: '/api/channels/policy',
    input: z.strictObject({ channel: ChannelId, policy: Policy }),
    output: Done,
  }),
  // every attachment's home, paused and feature settings (the control key), or the caller companion's own (its key)
  settings: call({
    method: 'GET',
    path: '/api/channels/settings',
    input: z.object({}),
    output: z.array(ChannelSetting),
  }),
  // the control key's: make `companion`'s `app` home, turn it off or on there, or set a feature's value on its channels of
  // that app; refused with why when the rules say no (a paused app can't be home, the home can't be paused, the last app
  // stays on)
  setting: call({
    method: 'POST',
    path: '/api/channels/setting',
    input: z.strictObject({
      companion: CompanionName,
      app: z.enum(CHAT_APPS),
      change: z.discriminatedUnion('set', [
        z.strictObject({ set: z.literal('home') }),
        z.strictObject({ set: z.literal('paused'), paused: z.boolean() }),
        z.strictObject({ set: z.literal('feature'), key: z.string().min(1).max(60), value: z.unknown() }),
      ]),
      by: z.string().max(200),
    }),
    output: Done,
  }),
  // the control key's: start linking a WhatsApp channel to the person's phone (a QR code, or a code for `phone`)
  link: call({
    method: 'POST',
    path: '/api/channels/link',
    input: z.strictObject({ channel: ChannelId, phone: z.string().max(32) }),
    output: Done,
  }),
  // the control key's: the person's channels and attachments as the cluster now has them, applied live
  apply: call({
    method: 'POST',
    path: '/api/channels/apply',
    input: z.strictObject({ channels: z.array(Channel) }),
    output: Done,
  }),
  // the control key's: a lifecycle event the person gave (Pause, Resume, Restart, Remove)
  control: call({
    method: 'POST',
    path: '/api/channels/control',
    input: z.strictObject({ channel: ChannelId, event: z.enum(['PAUSE', 'RESUME', 'RESTART', 'REMOVE']) }),
    output: ChannelStatus,
  }),
} as const;
