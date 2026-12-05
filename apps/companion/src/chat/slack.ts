// The Slack transport: Bolt in Socket Mode (outbound only), the bot client and the owner's read-only user token.
// Slack-only code (requests, errands, the mirror's Slack copies, poll blocks) uses its extra methods directly.
import { mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { basename, join } from 'node:path';
import { App, LogLevel, SocketModeReceiver } from '@slack/bolt';
import type { Channel } from '@agentlab/companion-store';
import { WebClient, type ChatPostMessageArguments } from '@slack/web-api';
import {
  AGENT_FILES,
  DM_LINES,
  FILES,
  RECENT,
  RECENT_DM,
  callName,
  log,
  optionalSecret,
  ownerIn,
  secret,
} from '../config.ts';
import { guarded } from '../later.ts';
import type { Action, Button, Json, Message, ThreadMessage } from '../shapes.ts';
import { callsName, toSlack, withoutMention, withoutName } from '../text.ts';
import { say } from '../when.ts';
import type { Matcher, OnAction, OnChange, OnMessage, Person, PostOptions, Problem, Transport } from './transport.ts';

export const IGNORED = ['message_changed', 'message_deleted', 'bot_message', 'channel_join'];
export const WORDS = [undefined, 'thread_broadcast', 'file_share', 'bot_message', 'tombstone'];
const VIDEOS = ['.mp4', '.mov', '.webm'];
const SHARE_TRIES = 30;
const SHARE_EVERY = 2_000;
export const MANIFEST = join(import.meta.dir, '..', '..', 'slack-manifest.yml');
export const BROADCASTS = new Set(['here', 'channel', 'everyone']);
// code, Slack's own <…> tokens (mentions, links) and bare URLs: never tagged
const UNTOUCHED = /```[\s\S]*?(?:```|$)|`[^`\n]*`|<[^>\n]*>|https?:\/\/\S+/g;

function rec(v: unknown): Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Json) : {};
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function arr(v: unknown): Json[] {
  return Array.isArray(v) ? v.map(rec) : [];
}

function errorOf(e: unknown): string {
  const data = rec(rec(e)['data']);
  return str(data['error']) || (e instanceof Error ? e.message : String(e));
}

// The manifest's `bot` or `user` scopes.
export function wantedScopes(kind: string, path = MANIFEST): string[] {
  const out: string[] = [];
  let inside = false;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (new RegExp(`^ {4}${kind}:\\s*$`).test(line)) inside = true;
    else if (inside) {
      const m = /^\s+- (\S+)/.exec(line);
      if (m?.[1]) out.push(m[1]);
      else if (line.trim() && !line.trimStart().startsWith('#')) break;
    }
  }
  return out;
}

// Scopes the manifest asks for that a token wasn't granted (its auth.test's x-oauth-scopes); [] when unknown.
export function missingScopes(granted: string | null | undefined, kind: string): string[] {
  if (granted === null || granted === undefined) return [];
  let wanted: string[];
  try {
    wanted = wantedScopes(kind);
  } catch {
    return [];
  }
  const have = new Set(granted.split(','));
  return wanted.filter((s) => !have.has(s));
}

export const PING_TIMEOUT = 15_000; // ms Slack's pong may take: a busy moment is not a dead socket
export const RESEND_FOR = 60_000; // ms a send made while the socket reconnects waits for the new connection
const NOT_READY = ['slack_socket_mode_send_while_not_ready_error', 'slack_socket_mode_send_while_disconnected_error'];

// The part of Socket Mode's client a send goes through (Bolt's acks of events).
export interface SocketSender {
  send(id: string, body?: object, socket?: unknown): Promise<void>;
  websocket?: { isActive(): boolean };
  once(event: 'connected', fn: () => void): unknown;
  off(event: 'connected', fn: () => void): unknown;
}

// A send made while the socket reconnects (an ack, say) waits for the new connection and goes out on it, instead of
// failing unhandled and leaving Slack to deliver the event again.
export function resendWhenReady(client: SocketSender, waitMs = RESEND_FOR): void {
  const send = client.send.bind(client);
  client.send = async (id, body, socket) => {
    try {
      await send(id, body, socket);
    } catch (error) {
      if (!NOT_READY.includes(str(rec(error)['code']))) throw error;
      if (!client.websocket?.isActive()) await reconnected(client, waitMs);
      log.info('Slack socket back: sending what waited for it');
      await send(id, body); // on the new connection
    }
  };
}

function reconnected(client: SocketSender, waitMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const back = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      client.off('connected', back);
      reject(new Error(`the Slack socket was not back within ${waitMs / 1000} s`));
    }, waitMs);
    client.once('connected', back);
  });
}

export function memberName(u: Json): string {
  const p = rec(u['profile']);
  return str(p['display_name']) || str(u['real_name']) || str(u['name']) || str(u['id']);
}

export class SlackTransport implements Transport {
  readonly APP = 'Slack' as const;
  readonly HISTORY = true;
  readonly KNOWS_DELETIONS = true; // a deleted message stays as a tombstone, or is gone from conversations.replies
  readonly PUBLIC_BOT = false;
  readonly TOPICS = false;
  readonly GROUP_TOPICS = false;
  readonly OWN_ACCOUNT = false;
  readonly REPLIES_ONLY = false;
  readonly TRIGGER = false;
  readonly NATIVE = false;
  readonly GROUP_DIRECT = false;
  readonly TEAM_GROUPS = false;
  readonly GROUP_ACCESS = false;
  readonly GUEST_FILES = false;
  readonly AUTO_SETTLE = true;
  readonly ROUTE_BY_NAME = true;
  readonly AUTO_REPLY = true;
  readonly GONE = ['message_not_found', 'cant_update_message', 'edit_window_closed'];
  readonly ACTS_AS_OWNER: boolean;

  readonly app: App;
  readonly client: WebClient;
  readonly user: WebClient | null; // the owner's read-only token: errands, team mode, tags on others' messages
  private workspaceUrl = '';
  private me = '';
  private scopes: Record<string, string | null> = {};
  private people: { at: number; list: Json[]; byId: Map<string, Json> } = { at: 0, list: [], byId: new Map() };
  private others = new Map<string, Json>();
  private chans: { at: number; list: Channel[] } = { at: 0, list: [] };
  private names = new Map<string, string>();
  private ownerDm = '';
  private failedWhy = '';
  private seen: string[] = [];
  private watchers: OnChange[] = [];
  private handlers: OnMessage[] = [];
  readonly actions: [Matcher, OnAction][] = []; // every button handler, as registered (a test presses through them)
  private live = false;
  private tags: { from: Json[] | null; ids: Map<string, Set<string>>; pattern: RegExp | null } = {
    from: null,
    ids: new Map(),
    pattern: null,
  };

  constructor(opts: { client?: WebClient; user?: WebClient | null; app?: App } = {}) {
    const token = secret('bot-token.txt');
    if (opts.app) this.app = opts.app;
    else {
      const receiver = new SocketModeReceiver({
        appToken: optionalSecret('app-token.txt') || 'xapp-missing',
        logLevel: LogLevel.WARN,
        clientPingTimeout: PING_TIMEOUT,
      });
      resendWhenReady(receiver.client as unknown as SocketSender);
      this.app = new App({ token, receiver, logLevel: LogLevel.WARN, tokenVerificationEnabled: false });
    }
    this.client = opts.client ?? this.app.client;
    const userToken = optionalSecret('user-token.txt');
    this.user = opts.user !== undefined ? opts.user : userToken ? new WebClient(userToken) : null;
    this.ACTS_AS_OWNER = this.user !== null;
  }

  // Forget every cache (people, channels, who it is, messages seen): a test's fresh start.
  reset(): void {
    this.people = { at: 0, list: [], byId: new Map() };
    this.others.clear();
    this.chans = { at: 0, list: [] };
    this.names.clear();
    this.seen = [];
    this.me = '';
    this.ownerDm = '';
    this.failedWhy = '';
    this.tags = { from: null, ids: new Map(), pattern: null };
  }

  ownerClient(): WebClient {
    if (!this.user) throw new Error('no user token');
    return this.user;
  }

  onChange(fn: OnChange): void {
    this.watchers.push(fn);
  }

  changed(channel: string, ts: string | null | undefined): void {
    for (const fn of this.watchers) {
      try {
        fn(channel, ts ?? '');
      } catch (error) {
        log.warn('change watcher failed:', error);
      }
    }
  }

  // --- people -------------------------------------------------------------------------------------------------------

  async refreshPeople(): Promise<void> {
    const found: Json[] = [];
    try {
      let cursor: string | undefined;
      for (;;) {
        const res = await this.client.users.list({ limit: 500, ...(cursor ? { cursor } : {}) });
        found.push(...arr(res.members));
        cursor = res.response_metadata?.next_cursor || undefined;
        if (!cursor) break;
      }
    } catch (error) {
      log.warn('people list unavailable:', errorOf(error).slice(0, 80));
      this.people.at = Date.now();
      return;
    }
    this.people = {
      at: Date.now(),
      byId: new Map(found.map((u) => [str(u['id']), u])),
      list: found.filter((u) => !u['deleted'] && !u['is_bot']),
    };
  }

  // The workspace's active people (no bots), refreshed in the background every ten minutes.
  peopleList(): Json[] {
    if (Date.now() - this.people.at > 600_000) {
      this.people.at = Date.now();
      void guarded('slack people', () => this.refreshPeople());
    }
    return this.people.list;
  }

  colleagues(): Person[] {
    const owner = ownerIn('slack');
    return this.peopleList()
      .filter((u) => u['id'] !== owner && !(u['is_restricted'] || u['is_ultra_restricted'] || u['id'] === 'USLACKBOT'))
      .map((u) => ({ id: str(u['id']), name: memberName(u), avatar: str(rec(u['profile'])['image_48']) }))
      .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  }

  member(uid: string): Json {
    this.peopleList();
    const m = this.people.byId.get(uid) ?? this.others.get(uid);
    if (m) return m;
    void guarded('slack users.info', async () => {
      const res = await this.client.users.info({ user: uid });
      if (res.user) this.others.set(uid, rec(res.user));
    });
    return { id: uid };
  }

  name(uid: string): string {
    return memberName(this.member(uid));
  }

  avatar(uid: string): string {
    return str(rec(this.member(uid)['profile'])['image_48']);
  }

  findUser(text: string): [string | null, string] {
    const t = text.trim();
    const m = /^<?@?([UW][A-Z0-9]{6,})>?$/.exec(t);
    if (m?.[1]) return [m[1], ''];
    if (this.people.byId.has(t)) return [t, ''];
    const want = t.replace(/^@+/, '').toLowerCase();
    const names = (u: Json): string[] => {
      const p = rec(u['profile']);
      return [u['name'], u['real_name'], p['display_name'], p['real_name']]
        .map(str)
        .filter(Boolean)
        .map((x) => x.toLowerCase());
    };
    const everyone = this.peopleList();
    let hits = everyone.filter((u) => names(u).includes(want));
    if (!hits.length) hits = everyone.filter((u) => want && names(u).some((n) => n.includes(want)));
    if (hits.length === 1) return [str(hits[0]?.['id']), ''];
    if (!hits.length) return [null, `Nobody in Slack is called "${t}".`];
    const some = hits
      .slice(0, 5)
      .map((u) => this.name(str(u['id'])))
      .join(', ');
    return [null, `"${t}" matches ${hits.length} people (${some}); be more specific.`];
  }

  private nameIndex(): [Map<string, Set<string>>, RegExp | null] {
    const everyone = this.peopleList();
    if (this.tags.from !== everyone) {
      const ids = new Map<string, Set<string>>();
      const firsts = new Map<string, Set<string>>();
      const add = (map: Map<string, Set<string>>, k: string, id: string): void => {
        const set = map.get(k) ?? new Set<string>();
        set.add(id);
        map.set(k, set);
      };
      for (const u of everyone) {
        const p = rec(u['profile']);
        const id = str(u['id']);
        for (const n of [u['real_name'], p['real_name'], p['display_name']].map(str)) {
          if (n.trim()) add(ids, n.split(/\s+/).filter(Boolean).join(' ').toLowerCase(), id);
        }
        const real = (str(u['real_name']) || str(p['real_name'])).split(/\s+/).filter(Boolean);
        if (real.length > 1 && real[0]) add(firsts, real[0].toLowerCase(), id);
      }
      for (const [first, who] of firsts) for (const id of who) add(ids, first, id);
      for (const word of BROADCASTS) ids.delete(word);
      const alts = [...ids.keys()]
        .sort((a, b) => b.length - a.length)
        .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('|');
      this.tags = {
        from: everyone,
        ids,
        pattern: alts ? new RegExp(`(?<![\\w@/.+\\-])@(${alts})(?!\\w)`, 'gi') : null,
      };
    }
    return [this.tags.ids, this.tags.pattern];
  }

  // '@Reem AlWesmi' -> '<@U…>' for a name one workspace member has; code, links, emails and ambiguous names stay.
  tagNames(text: string): string {
    if (!text.includes('@')) return text;
    const [ids, pattern] = this.nameIndex();
    if (!pattern) return text;
    const tag = (whole: string, said: string): string => {
      const who = ids.get(said.split(/\s+/).filter(Boolean).join(' ').toLowerCase());
      return who?.size === 1 ? `<@${[...who][0] ?? ''}>` : whole;
    };
    const out: string[] = [];
    let at = 0;
    for (const kept of text.matchAll(UNTOUCHED)) {
      out.push(text.slice(at, kept.index).replace(pattern, tag), kept[0]);
      at = kept.index + kept[0].length;
    }
    out.push(text.slice(at).replace(pattern, tag));
    return out.join('');
  }

  ask(text: string | null | undefined): string {
    const ask = withoutMention(text, new Set([this.botUser(), ownerIn('slack')]));
    return this.readable(ask === (text ?? '') ? withoutName(ask, callName('slack')) : ask);
  }

  // Addressed to the bot: its tag, or its name when the owner turned that on.
  addressed(raw: string | null | undefined): boolean {
    const t = raw ?? '';
    return t.includes(`<@${this.botUser()}>`) || callsName(t, callName('slack'));
  }

  botUser(): string {
    return this.me;
  }

  dmOwner(): string {
    return this.ownerDm;
  }

  async openDm(uid: string): Promise<string> {
    const res = await this.client.conversations.open({ users: uid });
    return str(rec(res.channel)['id']);
  }

  isDm(channel: string): boolean {
    return channel.startsWith('D');
  }

  mention(uid: string): string {
    return `<@${uid}>`;
  }

  channelRef(channel: string): string {
    return `<#${channel}>`;
  }

  via(): string {
    return '';
  }

  async threadFor(_channel: string, ts: string): Promise<string> {
    return Promise.resolve(ts); // a top-level message is its own thread
  }

  // A channel id's name; '' for DMs. Cached from the channel list, else looked up in the background.
  channelName(channel: string): string {
    if (!channel.startsWith('C') && !channel.startsWith('G')) return '';
    const known = this.names.get(channel) ?? this.channels().find((c) => c.id === channel)?.name;
    if (known !== undefined) return known;
    this.names.set(channel, '');
    void guarded('slack channel name', async () => {
      const res = await this.client.conversations.info({ channel });
      this.names.set(channel, str(rec(res.channel)['name']));
    });
    return '';
  }

  async refreshChannels(): Promise<void> {
    const found: Channel[] = [];
    let cursor: string | undefined;
    for (;;) {
      const res = await this.client.conversations.list({
        types: 'public_channel,private_channel',
        exclude_archived: true,
        limit: 1000,
        ...(cursor ? { cursor } : {}),
      });
      found.push(
        ...arr(res.channels).map((c) => ({ id: str(c['id']), name: str(c['name']), member: Boolean(c['is_member']) })),
      );
      cursor = res.response_metadata?.next_cursor || undefined;
      if (!cursor) break;
    }
    this.chans = { at: Date.now(), list: found.sort((a, b) => a.name.localeCompare(b.name)) };
    for (const c of found) this.names.set(c.id, c.name);
  }

  // Public channels and private ones the bot is in (member: it can post), refreshed every five minutes.
  channels(): Channel[] {
    if (Date.now() - this.chans.at > 300_000) {
      this.chans.at = Date.now();
      void guarded('slack channel list', () => this.refreshChannels());
    }
    return this.chans.list;
  }

  async forgetChannels(): Promise<void> {
    this.chans.at = Date.now();
    await guarded('slack channel list', () => this.refreshChannels());
  }

  // Asked live, as an invite or a removal must count at once (a tag waiting for the invite starts within seconds).
  async botIn(channel: string): Promise<boolean> {
    try {
      const c = rec((await this.client.conversations.info({ channel })).channel);
      if (c['name']) this.names.set(channel, str(c['name']));
      return Boolean(c['is_member']);
    } catch {
      return false;
    }
  }

  // A message link built without an API call.
  link(channel: string, ts: string): string {
    return this.workspaceUrl && channel && ts ? `${this.workspaceUrl}archives/${channel}/p${ts.replace('.', '')}` : '';
  }

  permalink(channel: string, ts: string): string {
    return this.link(channel, ts);
  }

  // Slack markup -> plain text: <@U1> -> @name, <url|label> -> label (url).
  readable(text: string | null | undefined): string {
    return (text ?? '')
      .replace(/<@([A-Z0-9]+)>/g, (_m, id: string) => `@${this.name(id)}`)
      .replace(/<#[A-Z0-9]+\|([^>]+)>/g, '#$1')
      .replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, '$2 ($1)')
      .replace(/<(https?:\/\/[^>]+)>/g, '$1')
      .replaceAll('&amp;', '&')
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>');
  }

  // --- layout and sending ---------------------------------------------------------------------------------------------

  // Block Kit: `md` as a markdown block (mrkdwn sections if `legacy`), `note` as a grey context line.
  blocks(md?: string | null, note?: string | null, legacy = false): Json[] {
    const b: Json[] = [];
    const body = md ? this.tagNames(md) : '';
    const foot = note ? this.tagNames(note) : '';
    if (body) {
      if (legacy) {
        const t = toSlack(body, 11000);
        for (let i = 0; i < t.length; i += 2900)
          b.push({ type: 'section', text: { type: 'mrkdwn', text: t.slice(i, i + 2900) } });
      } else {
        b.push({ type: 'markdown', text: body.slice(0, 11500) });
      }
    }
    if (foot) b.push({ type: 'context', elements: [{ type: 'mrkdwn', text: mrkdwn(foot).slice(0, 2900) }] });
    return b;
  }

  buttonsBlock(items: readonly Button[]): Json {
    return {
      type: 'actions',
      elements: items.map(([a, label, v, style]) => ({
        type: 'button',
        action_id: a,
        value: v,
        text: { type: 'plain_text', text: label.slice(0, 75) },
        ...(style ? { style } : {}),
      })),
    };
  }

  // The message as blocks: md, then the note and buttons (buttons first if noteBelow); mrkdwn sections when Slack
  // refuses the markdown block. null when Slack refuses it (why: lastError()).
  private async send(
    call: (blocks: Json[] | undefined, text: string) => Promise<Json>,
    text: string,
    md: string | null | undefined,
    note: string | null | undefined,
    items: readonly Button[] | null | undefined,
    noteBelow = false,
  ): Promise<Json | null> {
    this.failedWhy = '';
    for (const legacy of [false, true]) {
      try {
        const body = this.blocks(md, null, legacy);
        const foot = this.blocks(null, note, legacy);
        const acts = items?.length ? [this.buttonsBlock(items)] : [];
        const b = noteBelow ? [...body, ...acts, ...foot] : [...body, ...foot, ...acts];
        return await call(b.length ? b : undefined, this.tagNames(text));
      } catch (error) {
        const why = errorOf(error);
        if (legacy || !why.includes('invalid_blocks')) {
          log.warn('slack send failed:', why);
          this.failedWhy = why;
          break;
        }
      }
    }
    return null;
  }

  lastError(): string {
    return this.failedWhy;
  }

  async post(channel: string, thread: string | null, text: string, opts: PostOptions = {}): Promise<string | null> {
    const r = await this.send(
      async (blocks, t) =>
        rec(
          await this.client.chat.postMessage({
            channel,
            text: t.slice(0, 3000),
            unfurl_links: false,
            ...(opts.previews ? {} : { unfurl_media: false }),
            ...(thread ? { thread_ts: thread } : {}),
            ...(opts.broadcast && thread ? { reply_broadcast: true } : {}),
            ...(blocks ? { blocks: blocks as never } : {}),
          } as ChatPostMessageArguments),
        ),
      text,
      opts.md,
      opts.note,
      opts.buttons,
      opts.noteBelow,
    );
    if (!r) return null;
    const ts = str(r['ts']);
    this.changed(channel, thread ?? ts);
    return ts;
  }

  async startThread(
    channel: string,
    _title: string,
    text: string,
    opts: Omit<PostOptions, 'broadcast' | 'noteBelow' | 'previews'> = {},
  ): Promise<[string | null, string | null]> {
    const ts = await this.post(channel, null, text, opts);
    return [ts, ts];
  }

  async update(
    channel: string,
    ts: string,
    text: string,
    opts: Omit<PostOptions, 'broadcast' | 'noteBelow' | 'previews'> = {},
  ): Promise<boolean> {
    const r = await this.send(
      async (blocks, t) =>
        rec(
          await this.client.chat.update({
            channel,
            ts,
            text: t.slice(0, 3000),
            ...(blocks ? { blocks: blocks as never } : { blocks: [] }),
          }),
        ),
      text,
      opts.md,
      opts.note,
      opts.buttons,
    );
    if (!r) return false;
    this.changed(channel, ts);
    return true;
  }

  async endLine(channel: string, ts: string, text: string, note: string): Promise<void> {
    await this.update(channel, ts, text, { note });
  }

  async updateCaption(channel: string, ts: string, md: string): Promise<void> {
    await this.client.chat.update({ channel, ts, text: toSlack(this.tagNames(md), 3900) });
    this.changed(channel, ts);
  }

  async noteOnly(channel: string, thread: string | null, line: string): Promise<string | null> {
    return this.post(channel, thread, mrkdwn(line.replace(/:[a-z_]+:\s*/g, '')), { note: line });
  }

  // No admin notion here: everyone passes (only Telegram groups tell, for the admins-only guard).
  isAdmin(): Promise<boolean> {
    return Promise.resolve(true);
  }

  // Access comes from the access list alone here.
  accessIn(): boolean {
    return false;
  }

  // Guest mode is Telegram's: no chat here is a guest chat, and no turn's end changes a reply.
  isGuest(): boolean {
    return false;
  }

  guestClosed(): void {
    // no guest conversations here
  }

  guestPrivate(): boolean {
    return false;
  }

  turnEnded(): Promise<void> {
    return Promise.resolve();
  }

  // The turn this message started is over: the 👀 comes off.
  async reactDone(channel: string, ts: string): Promise<void> {
    await this.react(channel, ts, 'eyes', true);
  }

  // Only an app that shows a thinking line as a status of its own needs to know which task shows it.
  watchLines(): void {}

  async react(channel: string, ts: string, emoji: string, remove = false): Promise<void> {
    try {
      if (remove) await this.client.reactions.remove({ channel, timestamp: ts, name: emoji });
      else await this.client.reactions.add({ channel, timestamp: ts, name: emoji });
    } catch {
      // a reaction is a courtesy: already there, already gone, or not allowed
    }
  }

  // Delete one of the bot's own messages, waiting out Slack's rate limit; false when Slack refuses (gone counts as
  // deleted).
  async delete(channel: string, ts: string): Promise<boolean> {
    for (let i = 0; i < 10; i++) {
      try {
        await this.client.chat.delete({ channel, ts });
        return true;
      } catch (error) {
        const why = errorOf(error);
        if (why === 'message_not_found') return true;
        if (why !== 'ratelimited') {
          log.warn('not deleted:', channel, ts, why);
          return false;
        }
        const after = Number(rec(rec(error)['data'])['retryAfter'] ?? 3);
        await Bun.sleep(after * 1000);
      }
    }
    return false;
  }

  async upload(
    channel: string,
    thread: string | null,
    paths: string[],
    comment: string | null = null,
    find = false,
  ): Promise<string | null> {
    const video = paths.some((p) => VIDEOS.some((v) => p.toLowerCase().endsWith(v)));
    const r = rec(
      await this.client.filesUploadV2({
        channel_id: channel,
        ...(thread ? { thread_ts: thread } : {}),
        ...(comment ? { initial_comment: toSlack(this.tagNames(comment), 3900) } : {}),
        file_uploads: paths.map((p) => ({ file: p, filename: basename(p) })),
      }),
    );
    this.changed(channel, thread);
    if (!find || thread || !video) return null;
    return this.sharedTs(channel, fileIds(r));
  }

  // The ts of the message an upload became, from files.info shares, filled in once Slack has the file ready.
  private async sharedTs(channel: string, ids: string[]): Promise<string | null> {
    for (let i = 0; i < (ids.length ? SHARE_TRIES : 0); i++) {
      for (const id of ids) {
        try {
          const shares = rec(rec((await this.client.files.info({ file: id })).file)['shares']);
          for (const kind of ['public', 'private']) {
            for (const s of arr(rec(shares[kind])[channel])) if (str(s['ts'])) return str(s['ts']);
          }
        } catch (error) {
          log.warn('files.info failed:', id, errorOf(error));
        }
      }
      if (i < SHARE_TRIES - 1) await Bun.sleep(SHARE_EVERY);
    }
    return null;
  }

  // The ts of the message an upload made in `channel`, or '' when Slack doesn't say in time.
  async landed(channel: string, upload: Json | null, tries = 4): Promise<string> {
    const ids = fileIds(upload ?? {});
    for (let n = 0; n < (ids.length ? tries : 0); n++) {
      try {
        const shares = rec(rec((await this.client.files.info({ file: ids[0] ?? '' })).file)['shares']);
        for (const kind of ['private', 'public']) {
          const found = arr(rec(shares[kind])[channel]);
          if (found[0]) return str(found[0]['ts']);
        }
      } catch (error) {
        log.warn('upload not found:', errorOf(error).slice(0, 120));
        return '';
      }
      await Bun.sleep(500 * (n + 1));
    }
    return '';
  }

  async findUpload(channel: string, since: string | number): Promise<string | null> {
    const res = await this.client.conversations.history({ channel, oldest: Number(since).toFixed(6), limit: 50 });
    const m = arr(res.messages).find((x) => x['files'] && x['user'] === this.botUser());
    return m ? str(m['ts']) : null;
  }

  // A Slack message -> the chat ThreadMessage, `native` the message itself.
  threadMessage(m: Json): ThreadMessage {
    const user = str(m['user']);
    const raw = str(m['text']);
    const me = Boolean(user) && user === this.botUser();
    const who = str(rec(m['bot_profile'])['name']) || (user ? this.name(user) : '') || str(m['username']) || 'An app';
    const subtype = typeof m['subtype'] === 'string' ? m['subtype'] : undefined;
    return {
      ts: str(m['ts']),
      user,
      name: who,
      text: this.ask(raw).trim(),
      raw_text: raw,
      files: arr(m['files']),
      bot: Boolean(m['bot_id']) || me,
      me,
      mentioned: this.addressed(raw),
      edited: Boolean(m['edited']),
      deleted: subtype === 'tombstone',
      notice: !WORDS.includes(subtype),
      native: m,
    };
  }

  // Every message of the thread at `ts` (its root first), read by the bot or else as the owner; null when neither can.
  async replies(channel: string, ts: string): Promise<ThreadMessage[] | null> {
    for (const client of [this.client, this.user]) {
      if (!client) continue;
      try {
        const out: Json[] = [];
        let cursor: string | undefined;
        for (;;) {
          const r = await client.conversations.replies({ channel, ts, limit: 200, ...(cursor ? { cursor } : {}) });
          out.push(...arr(r.messages));
          cursor = r.response_metadata?.next_cursor || undefined;
          if (!r.has_more || !cursor) return out.map((m) => this.threadMessage(m));
        }
      } catch (error) {
        log.warn('thread unreadable:', channel, ts, errorOf(error).slice(0, 120));
      }
    }
    return null;
  }

  keep(): void {
    // Slack keeps every thread itself
  }

  async renameThread(): Promise<void> {
    // a Slack thread has no name
  }

  sentAt(msg: ThreadMessage): number {
    return Number(msg.ts);
  }

  // [path here, ''] of one Slack file downloaded into <folder>, else ['', why not].
  async fetch(f: Json, folder: string): Promise<[string, string]> {
    const url = str(f['url_private_download']) || str(f['url_private']);
    if (!url) return ['', 'Slack gave no link to it'];
    const fname = (str(f['name']) || str(f['id']) || 'file').replace(/[^\w.-]+/g, '_').slice(0, 80);
    const dir = join(FILES, folder);
    const path = join(dir, fname);
    try {
      mkdirSync(dir, { recursive: true });
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${secret('bot-token.txt')}` },
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      writeFileSync(path, new Uint8Array(await res.arrayBuffer()));
      chmodSync(path, 0o644);
    } catch (error) {
      log.warn('file download failed:', fname, error);
      return ['', `couldn't download it: ${String(error instanceof Error ? error.message : error).slice(0, 100)}`];
    }
    return [path, ''];
  }

  async download(files: readonly Json[], folder: string): Promise<string[]> {
    const out: string[] = [];
    for (const f of files) {
      const [p] = await this.fetch(f, folder);
      if (p) out.push(`${AGENT_FILES}/${folder}/${basename(p)}`);
    }
    return out;
  }

  // The Slack message behind a ThreadMessage (its fields, when it came without one).
  private raw(t: ThreadMessage): Json {
    if (t.native) return t.native;
    return {
      ts: t.ts,
      user: t.user,
      text: t.raw_text,
      files: t.files,
      ...(t.bot ? { bot_id: 'B', bot_profile: { name: t.name } } : {}),
    };
  }

  async transcript(msgs: readonly ThreadMessage[], folder: string | null = null): Promise<[string[], string[]]> {
    const me = this.botUser();
    const lines: string[] = [];
    const files: string[] = [];
    for (const t of msgs) {
      const m = this.raw(t);
      if (m['user'] === me) continue;
      let who = str(rec(m['bot_profile'])['name']) || this.name(str(m['user']) || '?');
      if (m['bot_id']) who += ' (app)';
      let text = str(m['text']);
      for (const a of arr(m['attachments'])) text += `\n${str(a['text']) || str(a['fallback'])}`;
      lines.push(`[${say(Number(m['ts']), 'stamp')}] ${who}: ${this.readable(text.trim())}`);
      const got = folder ? await this.download(arr(m['files']), folder) : [];
      if (got.length) lines.push(`    attached: ${got.map((g) => basename(g)).join(', ')}`);
      files.push(...got);
    }
    return [lines, files];
  }

  // The whole thread, or for a new message the ones before it: in a channel the last minutes, in a DM the last days.
  async threadMessages(
    channel: string,
    thread: string,
    triggerTs: string,
    since: string | null = null,
  ): Promise<ThreadMessage[]> {
    try {
      if (thread !== triggerTs || since) {
        const r = await this.client.conversations.replies({
          channel,
          ts: thread,
          limit: 200,
          ...(since ? { oldest: since } : {}),
        });
        return arr(r.messages).map((m) => this.threadMessage(m));
      }
      const dm = channel.startsWith('D');
      const oldest = (Number(triggerTs) - (dm ? RECENT_DM : RECENT)).toFixed(6);
      const r = await this.client.conversations.history({
        channel,
        latest: triggerTs,
        oldest,
        inclusive: true,
        limit: dm ? DM_LINES : 12,
      });
      return arr(r.messages)
        .reverse()
        .map((m) => this.threadMessage(m));
    } catch (error) {
      log.warn('context failed:', errorOf(error));
      return [];
    }
  }

  // --- connection and events ----------------------------------------------------------------------------------------

  async connect(): Promise<string> {
    const me = await this.client.auth.test();
    this.me = str(me.user_id);
    this.workspaceUrl = str(me.url);
    this.scopes['bot'] = str(rec(rec(me)['response_metadata'])['scopes'] ?? '') || null;
    const owner = ownerIn('slack');
    if (owner) this.ownerDm = await this.openDm(owner);
    await guarded('slack people', () => this.refreshPeople());
    await guarded('slack channel list', () => this.refreshChannels());
    return this.workspaceUrl;
  }

  workspace(): string {
    return this.workspaceUrl;
  }

  // The scopes the manifest asks for that a token lacks: without them messages go unseen.
  async checkSetup(): Promise<Problem[]> {
    const tokens: [string, string | null][] = [['bot', this.scopes['bot'] ?? null]];
    if (this.user) {
      try {
        const r = rec(await this.user.auth.test());
        tokens.push(['user', str(rec(r['response_metadata'])['scopes']) || null]);
      } catch (error) {
        log.warn('user token check failed:', errorOf(error));
      }
    }
    const out: Problem[] = [];
    for (const [kind, granted] of tokens) {
      const missing = missingScopes(granted, kind);
      if (missing.length) {
        log.warn(`Slack ${kind} token is missing scopes:`, missing.join(', '));
        out.push([
          `The Slack app is missing ${kind} scopes: ${missing.join(', ')}`,
          `Add them under OAuth & Permissions (${kind} token scopes), then reinstall the app. Until then some messages are never seen.`,
        ]);
      }
    }
    return out;
  }

  async serve(): Promise<void> {
    await this.app.start();
    this.live = true;
  }

  async close(): Promise<void> {
    if (this.live) await this.app.stop();
    this.live = false;
  }

  connected(): boolean {
    return this.live;
  }

  paired(): boolean {
    return true;
  }

  pairingDetail(): string {
    return '';
  }

  connectionError(): string {
    return '';
  }

  private once(ts: string): boolean {
    if (this.seen.includes(ts)) return false;
    this.seen.push(ts);
    this.seen.splice(0, Math.max(0, this.seen.length - 500));
    return true;
  }

  // Any message event (new, edited, deleted; anyone's): onChange for its thread.
  noticed(ev: Json): void {
    const msg = Object.keys(rec(ev['message'])).length
      ? rec(ev['message'])
      : Object.keys(rec(ev['previous_message'])).length
        ? rec(ev['previous_message'])
        : ev;
    const ts = str(msg['thread_ts']) || (msg === ev ? str(ev['deleted_ts']) : '') || str(msg['ts']);
    if (ts) this.changed(str(ev['channel']), ts);
  }

  // An edit that adds the companion's tag to a message: the message as it is now, or null.
  taggedByEdit(ev: Json): Json | null {
    if (ev['subtype'] !== 'message_changed') return null;
    const now = rec(ev['message']);
    const old = rec(ev['previous_message']);
    if (now['bot_id'] || !this.addressed(str(now['text'])) || this.addressed(str(old['text']))) return null;
    return { ...now, channel: ev['channel'], channel_type: ev['channel_type'] };
  }

  message(ev: Json, mentioned: boolean): Message {
    const ch = str(ev['channel']);
    const raw = str(ev['text']);
    return {
      channel: ch,
      ts: str(ev['ts']),
      thread: str(ev['thread_ts']) || null,
      user: str(ev['user']) || null,
      text: this.ask(raw).trim(),
      raw_text: raw,
      files: arr(ev['files']),
      mentioned,
      dm: this.isDm(ch),
      bot: Boolean(ev['bot_id']),
      native: ev,
    };
  }

  // Every message event: onChange first, then anyone's new words, once each, to the handler. An edit that adds the tag
  // counts as a new tagged message.
  async incoming(handler: OnMessage, event: Json, mentioned: boolean): Promise<void> {
    this.noticed(event);
    const edited = this.taggedByEdit(event);
    let ev = event;
    let tagged = mentioned;
    let once = str(event['ts']);
    if (edited) {
      log.info('tag added by an edit', str(event['channel']), str(edited['ts']));
      ev = edited;
      tagged = true;
      once = `${str(edited['ts'])}:tagged`;
    }
    if (ev['bot_id'] || IGNORED.includes(str(ev['subtype']))) return;
    if (this.once(once)) await handler(this.message(ev, tagged));
  }

  onMessage(handler: OnMessage): void {
    this.handlers.push(handler);
    this.app.event('app_mention', async ({ event }) => {
      await guarded('slack mention', () => this.incoming(handler, rec(event), true));
    });
    this.app.event('message', async ({ event }) => {
      const ev = rec(event);
      await guarded('slack message', () => this.incoming(handler, ev, this.addressed(str(ev['text']))));
    });
  }

  // Hand on a DM's messages since the companion's last reply, oldest first: ones it missed.
  async replay(channel: string): Promise<void> {
    const missed: Json[] = [];
    for (const m of arr((await this.client.conversations.history({ channel, limit: 20 })).messages)) {
      if (m['bot_id'] || m['user'] === this.botUser()) break;
      missed.push(m);
    }
    for (const m of missed.reverse()) {
      for (const handler of this.handlers) {
        await this.incoming(
          handler,
          { ...m, channel, channel_type: 'im' },
          str(m['text']).includes(`<@${this.botUser()}>`),
        );
      }
    }
    log.info('replayed', channel, missed.length);
  }

  action(body: Json): Action {
    const a = arr(body['actions'])[0] ?? {};
    const msg = rec(body['message']);
    return {
      action: str(a['action_id']),
      value: str(a['value']),
      user: str(rec(body['user'])['id']),
      channel: str(rec(body['channel'])['id']),
      ts: str(rec(body['container'])['message_ts']) || str(msg['ts']),
      thread: str(msg['thread_ts']) || null,
    };
  }

  // A button: acknowledge the press, hand the handler an Action.
  onAction(matcher: Matcher, handler: OnAction): void {
    this.actions.push([matcher, handler]);
    this.app.action(matcher, async ({ ack, body }) => {
      await ack();
      await guarded(`slack action ${String(matcher)}`, () => handler(this.action(rec(body))));
    });
  }

  // --- Slack-only layouts ---------------------------------------------------------------------------------------------

  // A poll as Block Kit: the intro, a section per option with a row of its voters (up to 9 pictures, then the names),
  // the note, the vote buttons.
  pollBlocks(intro: string, rows: [string, [string, string][], string][], note: string, items: Button[]): Json[] {
    const b = [...this.blocks(intro)];
    for (const [line, pics, names] of rows) {
      b.push(...this.blocks(line));
      if (names) {
        const shown = pics
          .filter(([, url]) => url)
          .map(([who, url]) => ({ type: 'image', image_url: url, alt_text: who }))
          .slice(0, 9);
        b.push({ type: 'context', elements: [...shown, { type: 'mrkdwn', text: names.slice(0, 2900) }] });
      }
    }
    b.push(...this.blocks(null, note));
    if (items.length) b.push(this.buttonsBlock(items));
    return b;
  }

  async postBlocks(channel: string, text: string, blocks: Json[], thread: string | null = null): Promise<string> {
    const r = await this.client.chat.postMessage({
      channel,
      text: this.tagNames(text),
      blocks: blocks as never,
      unfurl_links: false,
      ...(thread ? { thread_ts: thread } : {}),
    });
    return str(r.ts);
  }

  async updateBlocks(channel: string, ts: string, text: string, blocks: Json[]): Promise<void> {
    await this.client.chat.update({ channel, ts, text: this.tagNames(text), blocks: blocks as never });
  }
}

// Markdown links -> Slack's <url|label>, for mrkdwn text (a note's context line, notification text).
export function mrkdwn(text: string): string {
  return text.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<$2|$1>');
}

function fileIds(r: Json): string[] {
  return arr(r['files'])
    .flatMap((f) => [f, ...arr(f['files'])])
    .map((f) => str(f['id']))
    .filter(Boolean);
}
