// The chat apps the companion lives in: one interface, a transport per app. Everything outside the transports talks to
// the chat apps only through this module. Routing is explicit: a call about a conversation, a message or a person goes
// to that id's app (appOf: Discord's ids are "discord:<snowflake>", WhatsApp's hold an @, Telegram's are numbers, Slack's
// letters and digits: the registry in @agentlab/cluster), so an answer
// goes back only where its message came in. A call about none takes `app`, else the home app.
import { appOfFile, appOfId, CHAT_APPS, isChatApp, type ChatApp } from '@agentlab/cluster';
import type { Channel, Field } from '@agentlab/companion-store';
import * as config from '../config.ts';
import type { Button, Json, ThreadMessage } from '../shapes.ts';
import type { Matcher, OnAction, OnChange, OnMessage, Person, PostOptions, Problem, Transport } from './transport.ts';

for (const app of config.APP_IDS) {
  if (!isChatApp(app)) throw new Error(`COMPANION_APPS: '${app}' is not ${CHAT_APPS.join(', ')}`);
}

export const APP_IDS = config.APP_IDS as readonly ChatApp[];
export const MAIN_APP: ChatApp = APP_IDS[0] ?? 'slack';
const transports = new Map<ChatApp, Transport>();
// The apps the owner turned off on the hub, read once (pausing restarts the companion): loaded, so their ids still
// resolve, but not served, and every send to them is refused.
export let PAUSED: ReadonlySet<string> = new Set();

// Plug in each app's transport (main.ts at start; tests with fakes).
export function use(app: ChatApp, transport: Transport): void {
  transports.set(app, transport);
  PAUSED = new Set(config.paused().filter((a) => transports.has(a as ChatApp)));
}

// The app's transport out again (tests that plug in another app for a while).
export function unuse(app: ChatApp): void {
  transports.delete(app);
  PAUSED = new Set(config.paused().filter((a) => transports.has(a as ChatApp)));
}

export function setPaused(apps: readonly string[]): void {
  PAUSED = new Set(apps);
}

export function transportOf(app: ChatApp): Transport | undefined {
  return transports.get(app);
}

// Where what belongs to no conversation reaches the owner: the app they made home while it runs and isn't paused,
// else the main app.
export function home(): ChatApp {
  const made = config.home() as ChatApp;
  return transports.has(made) && !PAUSED.has(made) ? made : MAIN_APP;
}

export function appOf(ident: string | null | undefined): ChatApp {
  if (!ident) return home();
  return appOfId(ident) ?? 'slack'; // an id no app owns was always taken for Slack's
}

function on(ident?: string | null, app?: string | null): Transport {
  const which = (app || appOf(ident)) as ChatApp;
  const t = transports.get(which);
  if (!t) throw new Error(`${which} is not connected to this companion (it has ${APP_IDS.join(', ')})`);
  return t;
}

export function APP(): string {
  return on(null, MAIN_APP).APP;
}

// Reading as the owner (errands, team mode) needs Slack's user token.
export function actsAsOwnerAnywhere(): boolean {
  return [...transports.values()].some((t) => t.ACTS_AS_OWNER);
}

export function actsAsOwner(where: string): boolean {
  return Boolean(transports.get(appOf(where))?.ACTS_AS_OWNER);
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

export function whatsappTransport(): Transport | undefined {
  return transports.get('whatsapp');
}

// The Slack transport for the Slack-only features: for a conversation only when it is a Slack one.
export function slackTransport(where?: string | null): Transport | undefined {
  if (where !== undefined && where !== null && appOf(where) !== 'slack') return undefined;
  return transports.get('slack');
}

// --- connection ---------------------------------------------------------------------------------------------------

export async function connect(): Promise<string> {
  let out = '';
  for (const [app, t] of transports) {
    const url = await t.connect();
    if (app === MAIN_APP) out = url;
  }
  return out;
}

export function workspace(app?: string): string {
  return on(null, app ?? home()).workspace();
}

export async function checkSetup(): Promise<Problem[]> {
  const out: Problem[] = [];
  for (const t of transports.values()) out.push(...(await t.checkSetup()));
  return out;
}

// Receive every app's events (a paused app is not served) until the process ends.
export async function serve(): Promise<void> {
  await Promise.all([...transports].filter(([app]) => !PAUSED.has(app)).map(([, t]) => t.serve()));
}

export async function close(): Promise<void> {
  for (const t of transports.values()) await t.close();
}

export function connected(app?: string): boolean {
  if (app) return on(null, app).connected();
  return [...transports].every(([a, t]) => PAUSED.has(a) || t.connected());
}

export function paired(app: string): boolean {
  return on(null, app).paired();
}

export function pairingDetail(app: string): string {
  return on(null, app).pairingDetail();
}

// Can a message reach the owner on this app now: it runs here, isn't paused, is connected and paired?
export function reachable(app: string): boolean {
  return transports.has(app as ChatApp) && !PAUSED.has(app) && connected(app) && paired(app);
}

// The features the owner can turn on or off for this app: config.FEATURES whose capability its transport has.
export function features(app: string): Field[] {
  const t = transports.get(app as ChatApp);
  if (!t) return [];
  return (Object.entries(config.FEATURES) as [keyof typeof config.FEATURES, Field][])
    .filter(([cap]) => t[cap])
    .map(([, f]) => ({ ...f, default: config.defaultOf(f, app) }));
}

// A chat whose colleagues' asks stay in it, with no case in the owner's private chat: a group (config.FEATURES
// group_direct), or always a guest mention in someone's private chat (the owner doesn't see others' private talk).
export function groupDirect(channel: string | null | undefined): boolean {
  if (!channel) return false;
  return (!isDm(channel) && featureOn(appOf(channel), 'group_direct')) || guestPrivate(channel);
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

// Is this feature on for the app's channels: its transport has the capability and the owner turned it on?
export function featureOn(app: string, key: string): boolean {
  return features(app).some((f) => f.key === key) && config.feature(app, key) === true;
}

export function connectionError(app: string): string {
  return on(null, app).connectionError();
}

export function connections(): Record<string, boolean> {
  return Object.fromEntries([...transports].map(([app, t]) => [app, t.connected()]));
}

export function onMessage(handler: OnMessage): void {
  for (const t of transports.values()) t.onMessage(handler);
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

// The owner's user id in the app of `where` (or `app`; else the home app); '' on WhatsApp before they linked it.
export function owner(where?: string | null, app?: string | null): string {
  return config.ownerIn(app || appOf(where));
}

export function botUser(app?: string): string {
  return on(null, app ?? home()).botUser();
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

export function findUser(text: string, where?: string | null): [string | null, string] {
  return on(where).findUser(text);
}

export function colleagues(): Person[] {
  return [...transports.values()]
    .flatMap((t) => t.colleagues())
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
}

// The owner's private channel with the bot, in the app of `where`, or `app`, else the home app.
export function dmOwner(where?: string | null, app?: string | null): string {
  return on(where, app).dmOwner();
}

export async function openDm(uid: string): Promise<string> {
  return on(uid).openDm(uid);
}

export function isDm(channel: string): boolean {
  return on(channel).isDm(channel);
}

// Channels the hub may offer, every app's, cached; app says which.
export function channels(): Channel[] {
  return [...transports].flatMap(([app, t]) =>
    t.channels().map((c) => ({ id: c.id, name: c.name, member: c.member, app })),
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

// Where a conversation is, as a case or a task's audit reads it.
export function via(channel: string): string {
  const t = on(channel);
  const said = t.via(channel);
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
  if (!PAUSED.has(appOf(where))) return false;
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
  return (last ?? on(null, MAIN_APP)).lastError();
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
  opts: { md?: string | null; note?: string | null; buttons?: readonly Button[] | null; aloud?: string | null } = {},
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
  return config.hasAccess(user) || (Boolean(user) && on(channel).accessIn(channel, String(user)));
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
  return on(null, appOfFile(file)).fetch(file, folder);
}

// Save a message's files under FILES/<folder>; the paths as the agent sees them.
export async function download(files: readonly Json[] | null | undefined, folder: string): Promise<string[]> {
  const list = files ?? [];
  const first = list[0];
  if (!first) return [];
  return on(null, appOfFile(first)).download(list, folder);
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
