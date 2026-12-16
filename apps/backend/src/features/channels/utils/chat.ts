// The chat apps the companion lives in: one interface, a transport per channel. Everything outside the transports talks
// to the chat apps only through this module. A channel is keyed by its app when the companion runs that app itself or
// it is the companion's own channel of that app from before the channels service, else by the channel's id
// (the companion's KEYS). Routing is explicit: a call about a conversation, a message or a person goes to that id's channel
// (keyOf: an id a channel qualified as "<channel>/<app id>" names it; otherwise the app's id rules, Discord's
// "discord:<snowflake>", WhatsApp's @, Telegram's numbers, Slack's letters and digits from @agentlab/core's chat-apps, name the
// app, and its channel keyed by the app takes it), so an answer goes back only where its message came in. A call about
// none takes `key`, else the home channel.
import { adapter, appOfFile, appOfId, CHAT_APPS, isChatApp, type ChatApp } from '@agentlab/core/chat-apps';
import type { Ref, Resolution, ResolveAsk, SEEN_REASONS } from '@agentlab/core/people';
import type { Channel, Field } from '@agentlab/platform/companion';
import type { Button, Json, ThreadMessage } from '@/features/tasks/index.ts';
import type {
  ConversationKind,
  Matcher,
  OnAction,
  OnChange,
  OnMessage,
  Person,
  PostOptions,
  Problem,
  Transport,
} from '@agentlab/platform/chat';
import { FILE_CHANNEL, SEPARATOR } from '@agentlab/platform/chat/remote';
import { PARTLY } from '@agentlab/platform/chat/text';
import { companion, useCompanion, type Companion } from './companion.ts';

export let KEYS: readonly string[] = [];
export let MAIN_KEY = 'slack';
const transports = new Map<string, Transport>();
// The channels the owner turned off on the hub, read once (pausing restarts the companion): loaded, so their ids still
// resolve, but not served, and every send to them is refused.
export let PAUSED: ReadonlySet<string> = new Set();

// The companion that lives in these chat apps (its config at start, before anything speaks through them; tests too).
export function configure(side: Companion): void {
  for (const key of side.KEYS) {
    const app = side.appOfKey(key);
    if (!isChatApp(app)) throw new Error(`'${app}' (${key}) is not ${CHAT_APPS.join(', ')}`);
  }
  useCompanion(side);
  KEYS = side.KEYS;
  MAIN_KEY = KEYS[0] ?? 'slack';
}

// Plug in each channel's transport (main.ts at start; tests with fakes).
export function use(key: string, transport: Transport): void {
  transports.set(key, transport);
  PAUSED = new Set(
    companion()
      .paused()
      .filter((k) => transports.has(k)),
  );
}

// The channel's transport out again (tests that plug in another app for a while).
export function unuse(key: string): void {
  transports.delete(key);
  PAUSED = new Set(
    companion()
      .paused()
      .filter((k) => transports.has(k)),
  );
}

export function setPaused(keys: readonly string[]): void {
  PAUSED = new Set(keys);
}

export function transportOf(key: string): Transport | undefined {
  return transports.get(key);
}

// Where what belongs to no conversation reaches the owner: the channel they made home while it runs and isn't paused,
// else the main one.
export function home(): string {
  const made = companion().home();
  return transports.has(made) && !PAUSED.has(made) ? made : MAIN_KEY;
}

// The channel an id belongs to: the one it is qualified with, else the one keyed by its app, else the first of its app.
export function keyOf(ident: string | null | undefined): string {
  if (!ident) return home();
  const cut = ident.indexOf(SEPARATOR);
  if (cut > 0 && transports.has(ident.slice(0, cut))) return ident.slice(0, cut);
  const app = appOfId(ident) ?? 'slack'; // an id no app owns was always taken for Slack's
  if (transports.has(app)) return app;
  return [...transports.keys()].find((k) => companion().appOfKey(k) === app) ?? app;
}

// The chat app an id is from (its app's instructions, its words and markup).
export function appOf(ident: string | null | undefined): ChatApp {
  return companion().appOfKey(keyOf(ident)) as ChatApp;
}

// The channel a message's file came in on: the one it names, else its app's.
function keyOfFile(file: Json): string {
  const named = file[FILE_CHANNEL];
  if (typeof named === 'string' && transports.has(named)) return named;
  const app = appOfFile(file);
  if (transports.has(app)) return app;
  return [...transports.keys()].find((k) => companion().appOfKey(k) === app) ?? app;
}

// Whether the channel of an id (else the home one) is attached to this companion: one detached since has no transport.
export function attached(ident?: string | null): boolean {
  return transports.has(keyOf(ident));
}

function on(ident?: string | null, key?: string | null): Transport {
  const which = key || keyOf(ident);
  const t = transports.get(which);
  if (!t) throw new Error(`${which} is not connected to this companion (it has ${KEYS.join(', ')})`);
  return t;
}

export function APP(): string {
  return on(null, MAIN_KEY).APP;
}

// Reading as the owner (errands, team mode) needs Slack's user token.
export function actsAsOwnerAnywhere(): boolean {
  return [...transports.values()].some((t) => t.ACTS_AS_OWNER);
}

export function actsAsOwner(where: string): boolean {
  return Boolean(transports.get(keyOf(where))?.ACTS_AS_OWNER);
}

export function appName(where?: string | null): string {
  return on(where).APP;
}

export function history(where?: string | null): boolean {
  return on(where).HISTORY;
}

export function knowsDeletions(where: string): boolean {
  return on(where).KNOWS_DELETIONS;
}

export function publicBot(where: string): boolean {
  return on(where).PUBLIC_BOT;
}

export function topics(where: string): boolean {
  return on(where).TOPICS;
}

export function repliesOnly(where: string): boolean {
  return on(where).REPLIES_ONLY;
}

// How a prompt in `where` says to answer it: "Reply to this message" where only that reaches it.
export function replyHere(where: string, usual: string): string {
  return repliesOnly(where) ? 'Reply to this message' : usual;
}

export function ownAccount(where: string): boolean {
  return on(where).OWN_ACCOUNT;
}

// The first channel of an app (the one keyed by the app first).
function firstOf(app: ChatApp): string | undefined {
  if (transports.has(app)) return app;
  return [...transports.keys()].find((k) => companion().appOfKey(k) === app);
}

export function whatsappTransport(): Transport | undefined {
  const key = firstOf('whatsapp');
  return key ? transports.get(key) : undefined;
}

// The Slack transport for the Slack-only features: for a conversation only when it is a Slack one.
export function slackTransport(where?: string | null): Transport | undefined {
  if (where !== undefined && where !== null) return appOf(where) === 'slack' ? transports.get(keyOf(where)) : undefined;
  const key = firstOf('slack');
  return key ? transports.get(key) : undefined;
}

// The apps the companion can write in now, each once (a paused channel is not one), in the order they were plugged in.
export function apps(): ChatApp[] {
  const found = [...transports].filter(([key]) => !PAUSED.has(key)).map(([key]) => companion().appOfKey(key));
  return [...new Set(found)].filter(isChatApp);
}

// 'WhatsApp' for 'whatsapp': how people name an app.
export function appLabel(app: string): string {
  return isChatApp(app) ? adapter(app).name : app;
}

// The chat app an agent's "on" names ('WhatsApp', 'whatsapp', ' Slack '), or null for any other word.
export function appNamed(word: string): ChatApp | null {
  const low = word.trim().toLowerCase();
  return CHAT_APPS.find((app) => app === low || adapter(app).name.toLowerCase() === low) ?? null;
}

// --- connection ---------------------------------------------------------------------------------------------------

export async function connect(): Promise<string> {
  let out = '';
  for (const [key, t] of transports) {
    const url = await t.connect();
    if (key === MAIN_KEY) out = url;
  }
  return out;
}

export function workspace(key?: string): string {
  const which = key ?? home();
  return transports.has(which) ? on(null, which).workspace() : '';
}

export async function checkSetup(): Promise<Problem[]> {
  const out: Problem[] = [];
  for (const t of transports.values()) out.push(...(await t.checkSetup()));
  return out;
}

// Receive every channel's events (a paused one is not served) until the process ends.
export async function serve(): Promise<void> {
  await Promise.all([...transports].filter(([key]) => !PAUSED.has(key)).map(([, t]) => t.serve()));
}

export async function close(): Promise<void> {
  for (const t of transports.values()) await t.close();
}

export function connected(key?: string): boolean {
  if (key) return on(null, key).connected();
  return [...transports].every(([k, t]) => PAUSED.has(k) || t.connected());
}

export function paired(key: string): boolean {
  return on(null, key).paired();
}

export function pairingDetail(key: string): string {
  return on(null, key).pairingDetail();
}

// Can a message reach the owner on this channel now: it runs here, isn't paused, is connected and paired?
export function reachable(key: string): boolean {
  return transports.has(key) && !PAUSED.has(key) && connected(key) && paired(key);
}

// The features the owner can turn on or off for this channel: the companion's FEATURES whose capability its transport has.
export function features(key: string): Field[] {
  const t = transports.get(key);
  if (!t) return [];
  return (Object.entries(companion().FEATURES) as [keyof Transport, Field][])
    .filter(([cap]) => t[cap])
    .map(([, f]) => f);
}

// A chat whose colleagues' asks stay in it, with no case in the owner's private chat: a group (config.FEATURES
// group_direct), or always a guest mention in someone's private chat (the owner doesn't see others' private talk).
export function groupDirect(channel: string | null | undefined): boolean {
  if (!channel) return false;
  return (!isDm(channel) && featureOn(keyOf(channel), 'group_direct')) || guestPrivate(channel);
}

// A colleague's ask that stays where it was asked, with no case in the owner's private chat: groupDirect, or a DM to
// the bot while the owner keeps colleagues' DMs private (config colleague_dms_private, passed as dmsPrivate).
export function staysThere(channel: string | null | undefined, dmsPrivate: boolean): boolean {
  return groupDirect(channel) || (Boolean(channel) && dmsPrivate && isDm(channel ?? ''));
}

// A chat the app only answers in as a guest (Telegram guest mode); false where the app has none.
export function isGuest(channel: string): boolean {
  return on(channel).isGuest(channel);
}

// A guest chat from a private chat between two people; false where the app has none.
export function guestPrivate(channel: string): boolean {
  return on(channel).guestPrivate(channel);
}

// A guest conversation moved elsewhere (continued in private): the next mention in its chat opens a new one.
export function guestClosed(channel: string): void {
  on(channel).guestClosed(channel);
}

// The turn a message started is over: where the app answers a guest mention with one reply, it shows the final one.
export async function turnEnded(channel: string, ts: string, md: string, outcome: string): Promise<void> {
  if (isPaused(channel)) return;
  await on(channel).turnEnded(channel, ts, md, outcome);
}

// Is this feature on in the channel (its key, keyOf): its transport has the capability and the owner turned it on?
export function featureOn(channel: string, feature: string): boolean {
  return features(channel).some((f) => f.key === feature) && companion().feature(channel, feature) === true;
}

export function connectionError(key: string): string {
  return on(null, key).connectionError();
}

export function connections(): Record<string, boolean> {
  return Object.fromEntries([...transports].map(([key, t]) => [key, t.connected()]));
}

export function onMessage(handler: OnMessage): void {
  for (const t of transports.values()) t.onMessage(handler);
}

// Who has written in each thread (the message that started it counts) and in each chat, from the messages heard: what
// the send layer reads to tell whether a person is in the thread a message goes to.
const writers = new Map<string, Set<string>>();
const WRITERS_MAX = 5000;

const writersKey = (channel: string, thread: string | null): string => `${channel}\u0000${thread ?? ''}`;

// A message heard in `channel`: `thread` is its thread's ts, null when it is the thread's first message (then its own ts).
export function heard(channel: string, thread: string | null, ts: string, user: string | null): void {
  if (!user) return;
  for (const k of [writersKey(channel, thread ?? ts), writersKey(channel, null)]) {
    let set = writers.get(k);
    if (!set) {
      if (writers.size >= WRITERS_MAX) writers.delete(writers.keys().next().value as string);
      set = new Set();
      writers.set(k, set);
    }
    set.add(user);
  }
}

// Forgets every message heard (tests).
export function forgetWriters(): void {
  writers.clear();
  dms.clear();
}

// Has `user` written in the thread (in the chat, with no thread)? A thread not heard is asked of the chat app; no answer
// is no.
export async function wroteIn(channel: string, thread: string | null, user: string): Promise<boolean> {
  if (writers.get(writersKey(channel, thread))?.has(user)) return true;
  if (!thread) return false;
  const msgs = await replies(channel, thread).catch(() => null);
  return Boolean(msgs?.some((m) => m.user === user));
}

export function onAction(matcher: Matcher, handler: OnAction): void {
  for (const t of transports.values()) t.onAction(matcher, handler);
}

// The apps that show a thinking line as a status of their own learn which task still shows each one.
export function watchLines(showing: (ts: string) => { thread: string | null } | null): void {
  for (const t of transports.values()) t.watchLines(showing);
}

export function onChange(fn: OnChange): void {
  for (const t of transports.values()) t.onChange(fn);
}

export async function replay(channel: string): Promise<void> {
  await on(channel).replay(channel);
}

// --- people and places --------------------------------------------------------------------------------------------

// The owner's user id in the channel of `where` (or `key`; else the home one); '' on WhatsApp before they linked it.
export function owner(where?: string | null, key?: string | null): string {
  return companion().ownerIn(key || keyOf(where));
}

export function botUser(key?: string): string {
  return on(null, key ?? home()).botUser();
}

export function name(uid: string): string {
  return on(uid).name(uid);
}

export function avatar(uid: string): string {
  return on(uid).avatar(uid);
}

export function mention(uid: string): string {
  return on(uid).mention(uid);
}

// [user id, ''] or [null, why]; `prefer` are the people the task is about, picked among several of one name.
export function findUser(text: string, where?: string | null, prefer: readonly string[] = []): [string | null, string] {
  return on(where).findUser(text, prefer);
}

export async function userByEmail(email: string, where?: string | null): Promise<[string | null, string]> {
  return on(where).userByEmail(email);
}

// The transport of an app's first channel.
function onApp(app: ChatApp): Transport {
  const key = firstOf(app);
  if (!key) throw new Error(`${app} is not connected to this companion (it has ${KEYS.join(', ')})`);
  return on(null, key);
}

// The same in another app's people: its first channel's transport answers.
export function findUserIn(app: ChatApp, text: string, prefer: readonly string[] = []): [string | null, string] {
  return onApp(app).findUser(text, prefer);
}

export async function userByEmailIn(app: ChatApp, email: string): Promise<[string | null, string]> {
  return onApp(app).userByEmail(email);
}

// The owner's people list, which lives in their channels service: where the companion asks whom a name means and tells
// what it saw in use. Ids here are the companion's (a channel's qualified ids), the list's are channel + the app's own id.
export interface PeoplePort {
  // the list's address of an id of the companion's (null when it is no channel's)
  ref(uid: string): Ref | null;
  // the companion's id of an identity the list gave
  uid(spot: Ref): string;
  // the list's channel of a conversation's or person's id
  channelOf(ident: string | null | undefined): string | null;
  resolve(ask: ResolveAsk): Promise<Resolution>;
  seen(a: Ref, b: Ref, reason: (typeof SEEN_REASONS)[number]): Promise<void>;
}

let list: PeoplePort | null = null;

// Plug in the people list (main.ts at start; tests with an in-process one); none: names are found in the apps alone.
export function usePeople(port: PeoplePort | null): void {
  list = port;
}

export function people(): PeoplePort | null {
  return list;
}

// Does writing to this person (an id) go out as the owner's own account? (WhatsApp)
export function writesAsOwner(uid: string): boolean {
  return attached(uid) && on(uid).OWN_ACCOUNT;
}

export function colleagues(): Person[] {
  return [...transports.values()]
    .flatMap((t) => t.colleagues())
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
}

// The owner's private channel with the bot, in the channel of `where`, or `key`, else the home one.
export function dmOwner(where?: string | null, key?: string | null): string {
  return on(where, key).dmOwner();
}

export async function openDm(uid: string): Promise<string> {
  const dm = await on(uid).openDm(uid);
  dms.set(dm, uid);
  return dm;
}

// Whose private chat with the bot each channel is, from the chats opened for a person (openDm).
const dms = new Map<string, string>();

// The person whose private chat `channel` is, when it was opened here for them; else null.
export function dmWith(channel: string): string | null {
  return dms.get(channel) ?? null;
}

export function isDm(channel: string): boolean {
  return on(channel).isDm(channel);
}

// Channels the hub may offer, every app's, cached; app says which.
export function channels(): Channel[] {
  return [...transports].flatMap(([key, t]) =>
    t.channels().map((c) => ({ id: c.id, name: c.name, member: c.member, app: companion().appOfKey(key) })),
  );
}

export async function forgetChannels(): Promise<void> {
  for (const t of transports.values()) await t.forgetChannels();
}

export function channelName(channel: string): string {
  return on(channel).channelName(channel);
}

export function channelRef(channel: string): string {
  return on(channel).channelRef(channel);
}

// The app's own words for where a conversation is ('in your WhatsApp chat with Sam (+1…)', a person's 1:1 chat); '' where
// it has none.
export function namedVia(channel: string): string {
  return on(channel).via(channel);
}

// A person as the agent reads them: their name, never a phone number (an unnamed WhatsApp contact has none to give).
export function nameForAgent(uid: string): string {
  return on(uid).nameForAgent(uid);
}

// The row of the context table a new message in `channel` reads.
export function contextKind(channel: string): ConversationKind {
  return on(channel).contextKind(channel);
}

// Where a conversation is, as a case or a task's audit reads it.
export function via(channel: string): string {
  const t = on(channel);
  const said = namedVia(channel);
  if (said) return said;
  if (t.isDm(channel)) return 'in a DM';
  const chan = t.channelName(channel);
  return chan ? `in #${chan}` : 'in a channel';
}

export async function botIn(channel: string): Promise<boolean> {
  return on(channel).botIn(channel);
}

export function link(channel: string, ts: string): string {
  return on(channel).link(channel, ts);
}

export function permalink(channel: string, ts: string): string {
  return on(channel).permalink(channel, ts);
}

// The message a link points to, in whichever connected app it is from: [channel, ts, thread ts]; null when none knows it.
export function messageAt(link: string): [string, string, string] | null {
  for (const [key, t] of transports) {
    if (PAUSED.has(key)) continue;
    const at = t.messageAt(link);
    if (at) return at;
  }
  return null;
}

// The link to a message the app can give one for (a channel's, a thread's or a DM's); '' for a message it did not
// send, or an app with no links (WhatsApp, a Telegram private chat with no topic, a Discord chat outside any guild).
export function messageLink(channel: string, ts: string | null): string {
  return ts ? on(channel).permalink(channel, ts) : '';
}

export async function threadFor(channel: string, ts: string, title: string): Promise<string> {
  return on(channel).threadFor(channel, ts, title);
}

// --- messages -----------------------------------------------------------------------------------------------------

let last: Transport | null | undefined; // the transport last sent through (null: refused as paused), for lastError()

function sent<R>(t: Transport, result: R): R {
  last = t;
  return result;
}

function isPaused(where: string): boolean {
  if (!PAUSED.has(keyOf(where))) return false;
  last = null;
  return true;
}

// Start a conversation the bot opens itself: posts a head message, returns [thread, ts], [null, null] when refused.
export async function startThread(
  channel: string,
  title: string,
  text: string,
  opts: { md?: string | null; note?: string | null; buttons?: readonly Button[] | null } = {},
): Promise<[string | null, string | null]> {
  if (isPaused(channel)) return [null, null];
  const t = on(channel);
  return sent(t, await t.startThread(channel, title, text, opts));
}

export async function post(
  channel: string,
  thread: string | null,
  text: string,
  opts: PostOptions = {},
): Promise<string | null> {
  if (isPaused(channel)) return null;
  const t = on(channel);
  return sent(t, await t.post(channel, thread, text, opts));
}

export function lastError(): string {
  if (last === null) return 'paused';
  return (last ?? on(null, MAIN_KEY)).lastError();
}

// After a post that returned the first message's ts: how far a text sent as several messages got when it stopped
// partway ('only 1 of 3 messages were sent: …'), else ''. What is out stays out: it is never sent again.
export function partial(): string {
  const why = lastError();
  return PARTLY.test(why) ? why : '';
}

export class RefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RefusedError';
  }
}

// A send's result, or RefusedError when it failed: for callers that can't go on without it.
export function must<R>(result: R | null | undefined | false | '', what: string): R {
  if (!result) throw new RefusedError(lastError() || `${APP()} refused ${what}`);
  return result;
}

// Does `why` (a refusal's text) say the message in `channel` no longer exists, or can't be changed any more?
export function gone(channel: string, why: string): boolean {
  return on(channel).GONE.some((marker) => why.includes(marker));
}

export async function update(
  channel: string,
  ts: string,
  text: string,
  opts: {
    md?: string | null;
    note?: string | null;
    buttons?: readonly Button[] | null;
    aloud?: string | null;
    firstPiece?: boolean;
  } = {},
): Promise<boolean> {
  if (isPaused(channel)) return false;
  const t = on(channel);
  return sent(t, await t.update(channel, ts, text, opts));
}

// A turn's thinking line closes with its last word; a transport may say it its own way (WhatsApp's status message).
export async function endLine(
  channel: string,
  ts: string,
  text: string,
  note: string,
  waiting: boolean,
  inT3: boolean,
): Promise<void> {
  if (isPaused(channel)) return;
  await on(channel).endLine(channel, ts, text, note, waiting, inT3);
}

export async function noteOnly(channel: string, thread: string | null, line: string): Promise<string | null> {
  if (isPaused(channel)) return null;
  const t = on(channel);
  return sent(t, await t.noteOnly(channel, thread, line));
}

// Is `user` an admin of the group `channel`: true in a private chat and on apps with no admins; false when Telegram
// can't say (the safer guard).
export async function isAdmin(channel: string, user: string): Promise<boolean> {
  return on(channel).isAdmin(channel, user);
}

// May `user` give work in `channel`: the owner and the access list everywhere, and where the app allows it (Telegram's
// group_access) anyone writing in a group the owner added it to, for that group's asks only.
export function hasAccessIn(channel: string, user: string | null | undefined): boolean {
  return companion().hasAccess(user) || (Boolean(user) && on(channel).accessIn(channel, String(user)));
}

// The turn a message started is over: its 👀 comes off, or the app marks it done.
export async function reactDone(channel: string, ts: string): Promise<void> {
  if (isPaused(channel)) return;
  await on(channel).reactDone(channel, ts);
}

export async function react(channel: string, ts: string, emoji: string, remove = false): Promise<void> {
  if (!isPaused(channel)) await on(channel).react(channel, ts, emoji, remove);
}

export async function del(channel: string, ts: string): Promise<boolean> {
  return !isPaused(channel) && (await on(channel).delete(channel, ts));
}

// Send files with an optional Markdown comment; the ts of their message where known. Throws when refused.
export async function upload(
  channel: string,
  thread: string | null,
  paths: readonly string[],
  comment: string | null = null,
  find = false,
): Promise<string | null> {
  if (isPaused(channel)) throw new RefusedError('paused');
  const t = on(channel);
  return sent(t, await t.upload(channel, thread, [...paths], comment, find));
}

export async function updateCaption(channel: string, ts: string, md: string): Promise<void> {
  if (isPaused(channel)) throw new RefusedError('paused');
  await on(channel).updateCaption(channel, ts, md);
}

export async function findUpload(channel: string, since: string | number): Promise<string | null> {
  return on(channel).findUpload(channel, since);
}

export async function fetchFile(file: Json, folder: string): Promise<[string, string]> {
  return on(null, keyOfFile(file)).fetchFile(file, folder);
}

// A file the agent found by search or history (its id or link) into <folder>, from the conversation's app: [path, ''] or
// ['', why not].
export async function fetchRef(channel: string, ref: string, folder: string): Promise<[string, string]> {
  return on(channel).fetchRef(ref, folder);
}

// Save a message's files under FILES/<folder>; the paths as the agent sees them.
export async function download(files: readonly Json[] | null | undefined, folder: string): Promise<string[]> {
  const list = files ?? [];
  const first = list[0];
  if (!first) return [];
  return on(null, keyOfFile(first)).download(list, folder);
}

export async function replies(channel: string, thread: string): Promise<ThreadMessage[] | null> {
  return on(channel).replies(channel, thread);
}

export function keep(channel: string, thread: string): void {
  on(channel).keep(channel, thread);
}

// The task's chat got a new title: where threads have names (Telegram topics) the thread takes it. Never throws.
export async function renameThread(channel: string, thread: string, title: string): Promise<void> {
  await on(channel).renameThread(channel, thread, title);
}

export function sentAt(msg: ThreadMessage): number {
  return on(msg.user || null).sentAt(msg);
}

export async function threadMessages(
  channel: string,
  thread: string,
  triggerTs: string,
  since: string | null = null,
): Promise<ThreadMessage[]> {
  return on(channel).threadMessages(channel, thread, triggerTs, since);
}

// Messages (one conversation's) -> [transcript lines, downloaded file paths], skipping the bot's own.
export async function transcript(
  msgs: readonly ThreadMessage[],
  folder: string | null = null,
): Promise<[string[], string[]]> {
  const who = msgs.find((m) => m.user)?.user ?? null;
  return on(who).transcript(msgs, folder);
}

// `user`'s own untagged messages just before `before`, with no one else's between: an ask written in parts.
export function leadUp(msgs: readonly ThreadMessage[], user: string, before: string): ThreadMessage[] {
  const run: ThreadMessage[] = [];
  const earlier = msgs.filter((m) => Number(m.ts) < Number(before)).sort((a, b) => Number(b.ts) - Number(a.ts));
  for (const m of earlier) {
    if (m.user !== user || m.bot || m.notice || m.deleted || m.mentioned) break;
    run.unshift(m);
  }
  return run;
}

// The person's words, readable: without the mention that addressed the companion.
export function ask(text: string | null | undefined, where?: string | null): string {
  return on(where).ask(text);
}

// App markup -> plain text for people and the agent, mentions as @Name.
export function readable(text: string | null | undefined, where?: string | null): string {
  return on(where).readable(text);
}
