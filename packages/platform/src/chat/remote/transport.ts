// One channel of the person's channels service, as the companion's Transport (contracts/channels): what the channel
// hears arrives as inbound events (deliver), sends go out on its outbound queue and wait for their result (a send
// never throws: null and lastError()), reads are queries. The calls the Transport contract answers at once come from
// what the service already answered (the directory and every event's lookups); one it never answered is asked for
// there and then (ChannelLink.lookupNow). Ids: a channel with bare ids hands up the app's own ids, so everything the
// companion stored under them keeps resolving; any other channel hands them up as
// `<channel id>/<app id>`, so two channels of one app never mix.
import { basename, join, relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Effect } from 'effect';
import * as fs from '../../files/fs.ts';
import { edge } from '../../io/edge.ts';
import { every, type Timer } from '../../io/time.ts';
import type {
  AddressEntry,
  Action,
  ConversationKind,
  Json,
  Matcher,
  Message,
  OnAction,
  OnChange,
  OnMessage,
  Person,
  PostOptions,
  Problem,
  ThreadMessage,
  Transport,
} from '../contract.ts';
import { adapter as registered, type ChatApp } from '@agentlab/core/chat-apps';
import type { Channel as Conversation } from '../../companion/index.ts';
import {
  lookupKey,
  type ChannelStatus,
  type Directory,
  type Flags,
  type Inbound,
  type Lookup,
  type LookupCall,
  type LookupFn,
  type Policy,
  type Query,
  type Send,
  type Sent,
} from '@agentlab/core/channels';
import type { Logger } from '../../log/index.ts';
import { agentName } from '../limits.ts';
import { errorText } from '../../utils/text.ts';

// How the RemoteTransport reaches its channel: production (link.ts) over HTTP, the queue and a worker thread; tests
// straight into an in-process service.
export interface ChannelLink {
  query(q: Query): Promise<{ result: unknown; lookups: Lookup[] }>;
  send(send: Send): Promise<Sent>;
  sendLater(send: Send): void; // bookkeeping nobody waits for (keep, guestClosed, lines)
  lookupNow(calls: LookupCall[]): Lookup[]; // the service's answers there and then (a few ms; [] when it can't)
  policy(policy: Policy): Promise<void>;
}

export interface RemoteOptions {
  channel: string; // its id
  app: ChatApp;
  bare: boolean; // hands up the app's own ids, unqualified
  link: ChannelLink;
  spool: string; // the companion's folder in the service's spool, as mounted here
  files: string; // where the companion saves files (config.FILES), as mounted here
  agentFiles: string; // the same folder as the agent sees it
  log: Logger;
  onDirectory?: (t: RemoteTransport) => void; // the channel said who it is and who the owner is
}

export const SEPARATOR = '/';
export const LINES_EVERY_MS = 5_000; // how often the thinking lines still shown are told to the channel
const LINES_KEPT = 500;

// The flags until the channel says its own: nothing it can do beyond the app's name.
function noFlags(app: ChatApp): Flags {
  return {
    APP: registered(app).name as Flags['APP'],
    ACTS_AS_OWNER: false,
    HISTORY: false,
    KNOWS_DELETIONS: false,
    PUBLIC_BOT: false,
    TOPICS: false,
    GROUP_TOPICS: false,
    OWN_ACCOUNT: false,
    REPLIES_ONLY: false,
    TRIGGER: false,
    NATIVE: false,
    SIGNS: false,
    GROUP_DIRECT: false,
    TEAM_GROUPS: false,
    GROUP_ACCESS: false,
    GUEST_FILES: false,
    AUTO_SETTLE: false,
    ROUTE_BY_NAME: false,
    GONE: [],
  };
}

function matches(matcher: Matcher, action: string): boolean {
  return typeof matcher === 'string' ? matcher === action : matcher.test(action);
}

export class RemoteTransport implements Transport {
  readonly id: string;
  readonly app: ChatApp;
  readonly bare: boolean;
  private readonly o: RemoteOptions;
  private readonly log: Logger;
  private dir: Directory | null = null;
  private status: ChannelStatus | null = null;
  private readonly memo = new Map<string, unknown>();
  private readonly messages: OnMessage[] = [];
  private readonly actions: [Matcher, OnAction][] = [];
  private readonly changes: OnChange[] = [];
  private failedWhy = '';
  private stopped: (() => void) | null = null;
  private showing: ((ts: string) => { thread: string | null } | null) | null = null;
  private readonly sentTs: string[] = []; // what its sends returned, newest last: the lines it may still show
  private toldLines = '';
  private linesTimer: Timer | null = null;

  constructor(o: RemoteOptions) {
    this.o = o;
    this.id = o.channel;
    this.app = o.app;
    this.bare = o.bare;
    this.log = o.log;
  }

  // --- ids ----------------------------------------------------------------------------------------------------------

  // An app id as the companion stores it.
  up(id: string): string {
    return this.bare || !id ? id : `${this.id}${SEPARATOR}${id}`;
  }

  // ...and as the app has it.
  down(id: string): string {
    const prefix = `${this.id}${SEPARATOR}`;
    return id.startsWith(prefix) ? id.slice(prefix.length) : id;
  }

  private upMessage(m: Message): Message {
    return { ...m, channel: this.up(m.channel), user: m.user ? this.up(m.user) : m.user, files: this.tagged(m.files) };
  }

  private upThread(m: ThreadMessage): ThreadMessage {
    return { ...m, user: this.up(m.user), files: this.tagged(m.files) };
  }

  private downThread(m: ThreadMessage): ThreadMessage {
    return { ...m, user: this.down(m.user), files: m.files.map((f) => this.untagged(f)) };
  }

  // A file of a qualified channel names its channel, so a download goes back the way it came (chat.channelOfFile).
  private tagged(files: Json[]): Json[] {
    return this.bare ? files : files.map((f) => ({ ...f, [FILE_CHANNEL]: this.id }));
  }

  private untagged(f: Json): Json {
    const { [FILE_CHANNEL]: _, ...rest } = f;
    return rest;
  }

  // --- what the channel tells it ----------------------------------------------------------------------------------

  // One inbound event of this channel (the companion's inbound worker, in order).
  async deliver(inbound: Inbound): Promise<void> {
    if ('lookups' in inbound) this.learn(inbound.lookups);
    switch (inbound.kind) {
      case 'message': {
        const m = this.upMessage(inbound.message);
        for (const handler of this.messages.slice()) await handler(m);
        return;
      }
      case 'action': {
        const a: Action = {
          ...inbound.action,
          user: this.up(inbound.action.user),
          channel: this.up(inbound.action.channel),
        };
        for (const [matcher, handler] of this.actions.slice()) if (matches(matcher, a.action)) await handler(a);
        return;
      }
      case 'change':
        for (const fn of this.changes.slice()) fn(this.up(inbound.conversation), inbound.ts);
        return;
      case 'status':
        this.status = inbound.status;
        return;
      case 'directory':
        this.useDirectory(inbound.directory);
        return;
      case 'grant':
      case 'setting':
        return; // the companion takes these (chat/service.ts), not the transport
    }
  }

  private useDirectory(d: Directory): void {
    this.dir = d;
    this.learn(d.lookups);
    this.o.onDirectory?.(this);
  }

  private learn(lookups: readonly Lookup[]): void {
    for (const [key, value] of lookups) this.memo.set(key, value);
  }

  // The channel's answer to a sync call, from what it already said, else asked there and then.
  private answer<T>(call: [LookupFn, ...string[]], fallback: T): T {
    const key = lookupKey(call);
    if (!this.memo.has(key)) this.learn(this.o.link.lookupNow([call]));
    return this.memo.has(key) ? (this.memo.get(key) as T) : fallback;
  }

  private async read(q: Query): Promise<unknown> {
    const { result, lookups } = await this.o.link.query(q);
    this.learn(lookups);
    return result;
  }

  // --- capability flags, as the channel's transport has them ---------------------------------------------------------

  private get flags(): Flags {
    return this.dir?.flags ?? noFlags(this.app);
  }
  get APP(): Flags['APP'] {
    return this.flags.APP;
  }
  get ACTS_AS_OWNER(): boolean {
    return this.flags.ACTS_AS_OWNER;
  }
  get HISTORY(): boolean {
    return this.flags.HISTORY;
  }
  get KNOWS_DELETIONS(): boolean {
    return this.flags.KNOWS_DELETIONS;
  }
  get PUBLIC_BOT(): boolean {
    return this.flags.PUBLIC_BOT;
  }
  get TOPICS(): boolean {
    return this.flags.TOPICS;
  }
  get GROUP_TOPICS(): boolean {
    return this.flags.GROUP_TOPICS;
  }
  get OWN_ACCOUNT(): boolean {
    return this.flags.OWN_ACCOUNT;
  }
  get REPLIES_ONLY(): boolean {
    return this.flags.REPLIES_ONLY;
  }
  get TRIGGER(): boolean {
    return this.flags.TRIGGER;
  }
  get NATIVE(): boolean {
    return this.flags.NATIVE;
  }
  get SIGNS(): boolean {
    return this.flags.SIGNS;
  }
  get GROUP_DIRECT(): boolean {
    return this.flags.GROUP_DIRECT;
  }
  get TEAM_GROUPS(): boolean {
    return this.flags.TEAM_GROUPS;
  }
  get GROUP_ACCESS(): boolean {
    return this.flags.GROUP_ACCESS;
  }
  get GUEST_FILES(): boolean {
    return this.flags.GUEST_FILES;
  }
  get AUTO_SETTLE(): boolean {
    return this.flags.AUTO_SETTLE;
  }
  get ROUTE_BY_NAME(): boolean {
    return this.flags.ROUTE_BY_NAME;
  }
  get GONE(): readonly string[] {
    return this.flags.GONE;
  }

  // --- connection ---------------------------------------------------------------------------------------------------

  // Reads the directory once; the channel's connection is the service's, so a channel that isn't up stops nothing here.
  async connect(): Promise<string> {
    await this.refresh();
    return this.workspace();
  }

  // The directory again (a channel that just came up, or after forgetChannels).
  async refresh(): Promise<void> {
    try {
      const got = (await this.read({ op: 'directory' })) as Directory | null;
      if (got) this.useDirectory(got);
    } catch (error) {
      this.log.info(`${this.id}: no directory yet:`, String(error));
    }
  }

  workspace(): string {
    return this.dir?.workspace ?? '';
  }

  async checkSetup(): Promise<Problem[]> {
    try {
      return (await this.read({ op: 'checkSetup' })) as Problem[];
    } catch (error) {
      return [[`${this.APP} (${this.id}) is not connected`, `See Channels on the hub: ${String(error)}`]];
    }
  }

  // Until close(): what it hears comes through deliver(), from the companion's inbound worker.
  serve(): Promise<void> {
    this.linesTimer ??= every(LINES_EVERY_MS, () => {
      this.tellLines();
    });
    return new Promise((resolve) => {
      this.stopped = resolve;
    });
  }

  close(): Promise<void> {
    this.linesTimer?.cancel();
    this.linesTimer = null;
    this.stopped?.();
    this.stopped = null;
    return Promise.resolve();
  }

  private live(): boolean {
    return (this.status?.state ?? (this.dir?.connected ? 'live' : 'connecting')) === 'live';
  }

  connected(): boolean {
    return this.live() && Boolean(this.dir?.connected);
  }

  paired(): boolean {
    return this.status?.state === 'pairing' ? false : Boolean(this.dir?.paired);
  }

  pairingDetail(): string {
    return this.status?.state === 'pairing' ? this.status.detail : (this.dir?.pairingDetail ?? '');
  }

  connectionError(): string {
    if (this.connected()) return '';
    const s = this.status;
    if (s?.state === 'failed') return `the channel failed: ${s.reason ?? 'unknown'}`;
    if (s?.state === 'paused') return 'the channel is paused';
    return s?.detail || this.dir?.connectionError || `the channel is ${s?.state ?? 'not up yet'}`;
  }

  onMessage(handler: OnMessage): void {
    this.messages.push(handler);
  }

  onAction(matcher: Matcher, handler: OnAction): void {
    this.actions.push([matcher, handler]);
  }

  onChange(fn: OnChange): void {
    this.changes.push(fn);
  }

  async replay(channel: string): Promise<void> {
    await this.read({ op: 'replay', conversation: this.down(channel) });
  }

  // --- people and places ------------------------------------------------------------------------------------------

  botUser(): string {
    return this.up(this.dir?.botUser ?? '');
  }

  owner(): string {
    return this.up(this.dir?.owner ?? '');
  }

  name(uid: string): string {
    return this.answer(['name', this.down(uid)], this.down(uid));
  }

  avatar(uid: string): string {
    return this.answer(['avatar', this.down(uid)], '');
  }

  mention(uid: string): string {
    return this.answer(['mention', this.down(uid)], this.name(uid));
  }

  findUser(text: string, prefer: readonly string[] = []): [string | null, string] {
    const call: [LookupFn, ...string[]] = ['findUser', text];
    if (prefer.length) call.push(prefer.map((id) => this.down(id)).join(','));
    const [id, why] = this.answer<[string | null, string]>(call, [null, `no one called ${text}`]);
    return [id ? this.up(id) : null, why];
  }

  async userByEmail(email: string): Promise<[string | null, string]> {
    const [id, why] = (await this.read({ op: 'userByEmail', email })) as [string | null, string];
    return [id ? this.up(id) : null, why];
  }

  colleagues(): Person[] {
    return (this.dir?.colleagues ?? []).map((p) => ({ ...p, id: this.up(p.id) }));
  }

  // The people list is the service's own: a companion asks it (resolve), never reads an address book.
  addressBook(): AddressEntry[] {
    return [];
  }

  dmOwner(): string {
    return this.up(this.dir?.dmOwner ?? '');
  }

  async openDm(uid: string): Promise<string> {
    return this.up(String(await this.read({ op: 'openDm', user: this.down(uid) })));
  }

  isDm(channel: string): boolean {
    return this.answer(['isDm', this.down(channel)], false);
  }

  contextKind(channel: string): ConversationKind {
    // unanswered: WhatsApp is read as a person's chat (reading more is safe, a group row would cut a 1:1 short)
    const unknown: ConversationKind = this.app === 'whatsapp' ? 'person' : 'group';
    return this.answer(['contextKind', this.down(channel)], this.isDm(channel) ? 'dm' : unknown);
  }

  nameForAgent(uid: string): string {
    return this.answer(['nameForAgent', this.down(uid)], agentName(this.name(uid)));
  }

  async isAdmin(channel: string, user: string): Promise<boolean> {
    return Boolean(await this.read({ op: 'isAdmin', conversation: this.down(channel), user: this.down(user) }));
  }

  accessIn(channel: string, user: string): boolean {
    return this.answer(['accessIn', this.down(channel), this.down(user)], false);
  }

  isGuest(channel: string): boolean {
    return this.answer(['isGuest', this.down(channel)], false);
  }

  guestPrivate(channel: string): boolean {
    return this.answer(['guestPrivate', this.down(channel)], false);
  }

  guestClosed(channel: string): void {
    this.o.link.sendLater({ op: 'guestClosed', conversation: this.down(channel) });
  }

  channels(): Conversation[] {
    return (this.dir?.conversations ?? []).map((c) => ({ ...c, id: this.up(c.id) }));
  }

  async forgetChannels(): Promise<void> {
    await this.read({ op: 'forgetChannels' });
    await this.refresh();
  }

  channelName(channel: string): string {
    return this.answer(['channelName', this.down(channel)], '');
  }

  channelRef(channel: string): string {
    return this.answer(['channelRef', this.down(channel)], this.down(channel));
  }

  via(channel: string): string {
    return this.answer(['via', this.down(channel)], '');
  }

  async botIn(channel: string): Promise<boolean> {
    return Boolean(await this.read({ op: 'botIn', conversation: this.down(channel) }));
  }

  link(channel: string, ts: string): string {
    return this.answer(['link', this.down(channel), ts], '');
  }

  permalink(channel: string, ts: string): string {
    return this.answer(['permalink', this.down(channel), ts], '');
  }

  messageAt(link: string): [string, string, string] | null {
    const at = this.answer<[string, string, string] | null>(['messageAt', link], null);
    return at ? [this.up(at[0]), at[1], at[2]] : null;
  }

  async threadFor(channel: string, ts: string, title: string): Promise<string> {
    return String(await this.read({ op: 'threadFor', conversation: this.down(channel), ts, title }));
  }

  // --- sends --------------------------------------------------------------------------------------------------------

  // A send's result; its refusal (or the channel being unreachable) kept for lastError().
  private async sent(send: Send): Promise<Sent> {
    let got: Sent;
    try {
      got = await this.o.link.send(send);
    } catch (error) {
      got = { ts: null, thread: null, refused: `not sent: ${errorText(error)}` };
    }
    this.learn(got.lookups ?? []);
    this.failedWhy = got.refused ?? '';
    if (got.ts) this.remember(got.ts);
    return got;
  }

  private remember(ts: string): void {
    this.sentTs.push(ts);
    if (this.sentTs.length > LINES_KEPT) this.sentTs.splice(0, this.sentTs.length - LINES_KEPT);
  }

  lastError(): string {
    return this.failedWhy;
  }

  async startThread(
    channel: string,
    title: string,
    text: string,
    opts: Omit<PostOptions, 'broadcast' | 'noteBelow' | 'previews'> = {},
  ): Promise<[string | null, string | null]> {
    const got = await this.sent({ op: 'startThread', conversation: this.down(channel), title, text, look: look(opts) });
    return [got.thread ?? got.ts, got.ts];
  }

  async post(channel: string, thread: string | null, text: string, opts: PostOptions = {}): Promise<string | null> {
    const got = await this.sent({
      op: 'post',
      conversation: this.down(channel),
      thread,
      text,
      look: {
        ...look(opts),
        ...(opts.broadcast ? { broadcast: true } : {}),
        ...(opts.noteBelow ? { noteBelow: true } : {}),
      },
    });
    return got.ts;
  }

  async update(
    channel: string,
    ts: string,
    text: string,
    opts: Omit<PostOptions, 'broadcast' | 'noteBelow' | 'previews'> = {},
  ): Promise<boolean> {
    return Boolean(
      (await this.sent({ op: 'update', conversation: this.down(channel), ts, text, look: look(opts) })).ts,
    );
  }

  async endLine(
    channel: string,
    ts: string,
    text: string,
    note: string,
    waiting: boolean,
    inT3: boolean,
  ): Promise<void> {
    await this.sent({ op: 'endLine', conversation: this.down(channel), ts, text, note, waiting, inT3 });
  }

  async noteOnly(channel: string, thread: string | null, line: string): Promise<string | null> {
    return (await this.sent({ op: 'noteOnly', conversation: this.down(channel), thread, line })).ts;
  }

  async turnEnded(channel: string, ts: string, md: string, outcome: string): Promise<void> {
    await this.sent({ op: 'turnEnded', conversation: this.down(channel), ts, md, outcome });
  }

  async react(channel: string, ts: string, emoji: string, remove = false): Promise<void> {
    await this.sent({ op: 'react', conversation: this.down(channel), ts, emoji, remove });
  }

  async reactDone(channel: string, ts: string): Promise<void> {
    await this.sent({ op: 'reactDone', conversation: this.down(channel), ts });
  }

  // The channel asks which task still shows each thinking line: it is told the ones its sends made that still do.
  watchLines(showing: (ts: string) => { thread: string | null } | null): void {
    this.showing = showing;
  }

  tellLines(): void {
    const showing = this.showing;
    if (!showing) return;
    const shown: [string, string | null][] = [];
    for (const ts of this.sentTs) {
      const line = showing(ts);
      if (line) shown.push([ts, line.thread]);
    }
    const text = JSON.stringify(shown);
    if (text === this.toldLines) return;
    this.toldLines = text;
    this.o.link.sendLater({ op: 'lines', conversation: '', shown });
  }

  async delete(channel: string, ts: string): Promise<boolean> {
    return Boolean((await this.sent({ op: 'delete', conversation: this.down(channel), ts })).ts);
  }

  // Files go out through the spool: copied in, sent, then cleared. Throws when refused (the contract's upload).
  async upload(
    channel: string,
    thread: string | null,
    paths: string[],
    comment: string | null = null,
    find = false,
  ): Promise<string | null> {
    const batch = join('out', randomUUID());
    const dir = join(this.o.spool, batch);
    edge.sync(fs.mkdir(dir, { recursive: true }));
    try {
      const files = paths.map((p, i) => {
        const name = `${i}-${basename(p)}`;
        edge.sync(fs.copyFile(p, join(dir, name)));
        return join(batch, name);
      });
      const got = await this.sent({ op: 'upload', conversation: this.down(channel), thread, files, comment, find });
      if (got.refused) throw new Error(got.refused);
      return got.ts;
    } finally {
      edge.sync(fs.rm(dir, { recursive: true, force: true }));
    }
  }

  async updateCaption(channel: string, ts: string, md: string): Promise<void> {
    const got = await this.sent({ op: 'updateCaption', conversation: this.down(channel), ts, md });
    if (got.refused) throw new Error(got.refused);
  }

  async findUpload(channel: string, since: string | number): Promise<string | null> {
    const got = await this.read({ op: 'findUpload', conversation: this.down(channel), since });
    return typeof got === 'string' ? got : null;
  }

  // --- files and reads ------------------------------------------------------------------------------------------------

  // A file the channel saved in the spool (named relative to it), copied into the companion's files folder.
  private takeIn(spooled: string): string {
    const rel = relative('.', spooled);
    const target = join(this.o.files, rel);
    edge.sync(
      fs
        .mkdir(join(target, '..'), { recursive: true })
        .pipe(
          Effect.andThen(fs.copyFile(join(this.o.spool, rel), target)),
          Effect.andThen(fs.rm(join(this.o.spool, rel), { force: true })),
        ),
    );
    return rel;
  }

  async fetchFile(file: Json, folder: string): Promise<[string, string]> {
    const [path, why] = (await this.read({ op: 'fetch', file: this.untagged(file), folder })) as [string, string];
    return path ? [join(this.o.files, this.takeIn(path)), why] : ['', why];
  }

  async fetchRef(ref: string, folder: string): Promise<[string, string]> {
    const [path, why] = (await this.read({ op: 'fetchRef', ref, folder })) as [string, string];
    return path ? [join(this.o.files, this.takeIn(path)), why] : ['', why];
  }

  async download(files: readonly Json[], folder: string): Promise<string[]> {
    const got = (await this.read({ op: 'download', files: files.map((f) => this.untagged(f)), folder })) as string[];
    return got.map((p) => `${this.o.agentFiles}/${this.takeIn(p)}`);
  }

  async replies(channel: string, thread: string): Promise<ThreadMessage[] | null> {
    const got = (await this.read({ op: 'replies', conversation: this.down(channel), thread })) as
      ThreadMessage[] | null;
    return got ? got.map((m) => this.upThread(m)) : null;
  }

  keep(channel: string, thread: string): void {
    this.o.link.sendLater({ op: 'keep', conversation: this.down(channel), thread });
  }

  async renameThread(channel: string, thread: string, title: string): Promise<void> {
    await this.sent({ op: 'renameThread', conversation: this.down(channel), thread, title });
  }

  // When a message was sent: the channel's transport said it with each message it read (`at`).
  sentAt(msg: ThreadMessage): number {
    return msg.at ?? Math.round(Number(msg.ts) * 1000); // a ts without `at` is epoch seconds (Slack, WhatsApp)
  }

  async threadMessages(
    channel: string,
    thread: string,
    triggerTs: string,
    since: string | null = null,
  ): Promise<ThreadMessage[]> {
    const got = (await this.read({
      op: 'threadMessages',
      conversation: this.down(channel),
      thread,
      triggerTs,
      since,
    })) as ThreadMessage[];
    return got.map((m) => this.upThread(m));
  }

  async transcript(msgs: readonly ThreadMessage[], folder: string | null = null): Promise<[string[], string[]]> {
    const [lines, files] = (await this.read({
      op: 'transcript',
      msgs: msgs.map((m) => this.downThread(m) as unknown as Json),
      folder,
    })) as [string[], string[]];
    return [lines, files.map((p) => `${this.o.agentFiles}/${this.takeIn(p)}`)];
  }

  ask(text: string | null | undefined): string {
    return text ? this.askCall('ask', text) : '';
  }

  readable(text: string | null | undefined): string {
    return text ? this.askCall('readable', text) : '';
  }

  private askCall(fn: 'ask' | 'readable', text: string): string {
    return this.answer<string>([fn, text], text);
  }

  // --- the companion's policy ---------------------------------------------------------------------------------------

  async pushPolicy(policy: Policy): Promise<void> {
    await this.o.link.policy(policy);
  }

  state(): ChannelStatus | null {
    return this.status;
  }
}

// The key a file of a qualified channel carries (chat.channelOfFile).
export const FILE_CHANNEL = 'agentlab_channel';

type Look = NonNullable<Extract<Send, { op: 'update' }>['look']>;

function look(opts: Omit<PostOptions, 'broadcast' | 'noteBelow' | 'previews'>): Look {
  return {
    ...(opts.md !== undefined ? { md: opts.md } : {}),
    ...(opts.note !== undefined ? { note: opts.note } : {}),
    ...(opts.buttons !== undefined ? { buttons: opts.buttons ? opts.buttons.map((b) => [...b] as const) : null } : {}),
    ...(opts.aloud !== undefined ? { aloud: opts.aloud } : {}),
    ...(opts.firstPiece ? { firstPiece: true } : {}),
    ...(opts.color ? { color: opts.color } : {}),
  };
}
