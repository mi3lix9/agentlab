// The Slack transport: Bolt in Socket Mode (outbound only), the bot client and the owner's read-only user token.
// Slack-only code (requests, errands, the mirror's Slack copies, poll blocks) uses its extra methods directly.
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { App } from '@slack/bolt';
import type { Channel } from '../../companion/index.ts';
import * as fs from '../../files/fs.ts';
import { edge } from '../../io/edge.ts';
import { request } from '../../io/http.ts';
import { pause } from '../../io/time.ts';
import { ErrorCode, type ChatPostMessageArguments, type WebClient } from '@slack/web-api';
import { ownerClient, slackApp } from './link.ts';
import * as background from '../later.ts';
import { OUTBOX_FILE_MAX, OUTBOX_FILE_MAX_MB } from '../limits.ts';
import { pickUser } from '../people.ts';
import { CAPTION_MAX, chars, freeName, PARTLY, partly, PIECE_MAX, split, toSlack, withoutMention } from '../text.ts';
import { asRecord as rec, asRecords as arr, asString as str } from '../../utils/json.ts';
import { say } from '../when.ts';
import { CONTEXT, lookback } from '../context.ts';
import type {
  Action,
  Button,
  Json,
  Message,
  ThreadMessage,
  ConversationKind,
  AddressEntry,
  ChannelContext,
  Matcher,
  OnAction,
  OnChange,
  OnMessage,
  Person,
  PostOptions,
  Problem,
  ApiTransport,
} from '../contract.ts';
import type { Logger } from '../../log/index.ts';
import { errorText, escapeRegExp } from '../../utils/text.ts';
import { MINUTE_MS, SECOND_MS } from '../../utils/time.ts';

export const IGNORED = ['message_changed', 'message_deleted', 'bot_message', 'channel_join'];
export const WORDS = [undefined, 'thread_broadcast', 'file_share', 'bot_message', 'tombstone'];
const VIDEOS = ['.mp4', '.mov', '.webm'];
const SLACK_PIECE = PIECE_MAX;
const SHARE_TRIES = 30;
const SHARE_EVERY = 2_000;
const FILE_ID = /\bF[A-Z0-9]{8,}\b/;
const MESSAGE_LINK = /^https?:\/\/([^/\s]+)\/archives\/([A-Z0-9_]+)\/p(\d{7,})(?:\?(\S*))?$/;
export const MANIFEST = join(import.meta.dir, 'manifest.yml');
export const BROADCASTS = new Set(['here', 'channel', 'everyone']);
// code, Slack's own <…> tokens (mentions, links) and bare URLs: never tagged
const UNTOUCHED = /```[\s\S]*?(?:```|$)|`[^`\n]*`|<[^>\n]*>|https?:\/\/\S+/g;

// A mention as the agent reads it (readable's ids): @Omar Hejazi (U087YF7QHKR)
const ID_MENTION = /@[^@()\n<>]{1,80}? \(([UW][A-Z0-9]{6,})\)/g;

function errorOf(e: unknown): string {
  const data = rec(rec(e)['data']);
  return str(data['error']) || errorText(e);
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

// Scopes the manifest asks for that nothing breaks without: an email lookup is refused, and vacation mode drafts its
// replies without the owner's past ones, and each says so.
const OPTIONAL_SCOPES = new Set(['users:read.email', 'search:read']);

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
  return wanted.filter((s) => !have.has(s) && !OPTIONAL_SCOPES.has(s));
}

export function memberName(u: Json): string {
  const p = rec(u['profile']);
  return str(p['display_name']) || str(u['real_name']) || str(u['name']) || str(u['id']);
}

export class SlackTransport implements ApiTransport {
  readonly ctx: ChannelContext;
  private readonly log: Logger;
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
  readonly SIGNS = false;
  readonly GROUP_DIRECT = false;
  readonly TEAM_GROUPS = false;
  readonly GROUP_ACCESS = false;
  readonly GUEST_FILES = false;
  readonly AUTO_SETTLE = true;
  readonly ROUTE_BY_NAME = true;
  readonly GONE = ['message_not_found', 'cant_update_message', 'edit_window_closed'];
  readonly ACTS_AS_OWNER: boolean;

  readonly app: App;
  readonly client: WebClient;
  readonly user: WebClient | null; // the owner's read-only token: errands, team mode, tags on others' messages
  private workspaceUrl = '';
  private me = '';
  private appId = ''; // this app's own id, read from its bot user's profile on the first app-posted message
  private scopes: Record<string, string | null> = {};
  private people: { at: number; list: Json[]; byId: Map<string, Json> } = { at: 0, list: [], byId: new Map() };
  private readonly others = new Map<string, Json>();
  private readonly byEmail = new Map<string, { at: number; found: [string | null, string] }>(); // users.lookupByEmail, kept like the people list
  private chans: { at: number; list: Channel[] } = { at: 0, list: [] };
  private readonly names = new Map<string, string>();
  private readonly saved = new Map<string, string>(); // downloaded path -> its Slack file id
  private ownerDm = '';
  private failedWhy = '';
  private seen: string[] = [];
  private readonly watchers: OnChange[] = [];
  private readonly handlers: OnMessage[] = [];
  readonly actions: [Matcher, OnAction][] = []; // every button handler, as registered (a test presses through them)
  private live = false;
  private tags: { from: Json[] | null; ids: Map<string, Set<string>>; pattern: RegExp | null } = {
    from: null,
    ids: new Map(),
    pattern: null,
  };

  constructor(ctx: ChannelContext, opts: { client?: WebClient; user?: WebClient | null; app?: App } = {}) {
    this.ctx = ctx;
    this.log = ctx.log;
    this.app = opts.app ?? slackApp(ctx.secret, ctx.log);
    this.client = opts.client ?? this.app.client;
    this.user = opts.user !== undefined ? opts.user : ownerClient(this.ctx.secret);
    this.ACTS_AS_OWNER = this.user !== null;
  }

  // Forget every cache (people, channels, who it is, messages seen): a test's fresh start.
  reset(): void {
    this.people = { at: 0, list: [], byId: new Map() };
    this.others.clear();
    this.byEmail.clear();
    this.chans = { at: 0, list: [] };
    this.names.clear();
    this.saved.clear();
    this.seen = [];
    this.me = '';
    this.appId = '';
    this.ownerDm = '';
    this.failedWhy = '';
    this.tags = { from: null, ids: new Map(), pattern: null };
  }

  ownerClient(): WebClient {
    if (!this.user) throw new Error('no user token');
    return this.user;
  }

  // One Web API call as the bot, or as the owner with their read-only user token: what the channels service runs for a
  // companion's Slack-only features (contracts/channels SLACK_READS and SLACK_WRITES).
  async api(method: string, args: Json, owner: boolean): Promise<Json> {
    const client = owner ? this.ownerClient() : this.client;
    try {
      const answer: unknown =
        method === 'files.uploadV2' ? await client.filesUploadV2(args as never) : await client.apiCall(method, args);
      return rec(answer);
    } catch (error) {
      // Slack's own refusal (channel_not_found, not_in_channel…) goes back as Slack's answer, never a crash
      const e = rec(error);
      if (e['code'] === ErrorCode.PlatformError) return rec(e['data']);
      throw error;
    }
  }

  onChange(fn: OnChange): void {
    this.watchers.push(fn);
  }

  changed(channel: string, ts: string | null | undefined): void {
    for (const fn of this.watchers) {
      try {
        fn(channel, ts ?? '');
      } catch (error) {
        this.log.warn('change watcher failed:', error);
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
      this.log.warn('people list unavailable:', errorOf(error).slice(0, 80));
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
    if (Date.now() - this.people.at > 10 * MINUTE_MS) {
      this.people.at = Date.now();
      void background.guarded(this.log, 'slack people', () => this.refreshPeople());
    }
    return this.people.list;
  }

  colleagues(): Person[] {
    const owner = this.ctx.policy.owner();
    return this.peopleList()
      .filter((u) => u['id'] !== owner && !(u['is_restricted'] || u['is_ultra_restricted'] || u['id'] === 'USLACKBOT'))
      .map((u) => ({ id: str(u['id']), name: memberName(u), avatar: str(rec(u['profile'])['image_48']) }))
      .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  }

  // Everyone active in the workspace the owner could write to, with the phone and email of their profile when it shows one.
  addressBook(): AddressEntry[] {
    const owner = this.ctx.policy.owner();
    return this.peopleList()
      .filter((u) => u['id'] !== owner && u['id'] !== 'USLACKBOT')
      .map((u) => {
        const p = rec(u['profile']);
        return {
          id: str(u['id']),
          name: memberName(u),
          phone: str(p['phone']),
          email: str(p['email']),
          handle: str(u['name']),
          aliases: [],
        };
      });
  }

  member(uid: string): Json {
    this.peopleList();
    const m = this.people.byId.get(uid) ?? this.others.get(uid);
    if (m) return m;
    void background.guarded(this.log, 'slack users.info', async () => {
      const res = await this.client.users.info({ user: uid });
      if (res.user) this.others.set(uid, rec(res.user));
    });
    return { id: uid };
  }

  // One user, read (once, then cached) before answering; null when Slack can't say.
  private async lookup(uid: string): Promise<Json | null> {
    this.peopleList();
    const known = this.people.byId.get(uid) ?? this.others.get(uid);
    if (known) return known;
    try {
      const res = await this.client.users.info({ user: uid });
      if (!res.user) return null;
      this.others.set(uid, rec(res.user));
      return rec(res.user);
    } catch (error) {
      this.log.warn('user unreadable:', uid, errorOf(error).slice(0, 80));
      return null;
    }
  }

  // Whether a Slack message is a bot's. A message with a bot id is one unless an app posted it as a person (a user-token
  // app): its user is a person and its app isn't this one. This app's own posts with the owner's token (the vacation
  // replies) carry the owner as user and this app's id, so they stay bots. Reads the caches only (`warm` fills them);
  // what it can't tell counts as a bot.
  botMessage(m: Json): boolean {
    if (!m['bot_id']) return false;
    const user = str(m['user']);
    const app = str(m['app_id']);
    if (!user || !app || !this.appId || app === this.appId || user === this.botUser()) return true;
    const who = this.people.byId.get(user) ?? this.others.get(user);
    return !who || Boolean(who['is_bot']);
  }

  // Reads what `botMessage` needs for these messages: this app's id and the users of the ones an app posted.
  async warm(msgs: readonly Json[]): Promise<void> {
    const posted = msgs.filter((m) => m['bot_id'] && m['user'] && m['app_id']);
    if (!posted.length) return;
    if (!this.appId) this.appId = str(rec((await this.lookup(this.botUser()))?.['profile'])['api_app_id']);
    for (const uid of new Set(posted.map((m) => str(m['user'])))) await this.lookup(uid);
  }

  name(uid: string): string {
    return memberName(this.member(uid));
  }

  avatar(uid: string): string {
    return str(rec(this.member(uid)['profile'])['image_48']);
  }

  // [user id, ''] for an id, a @mention or a name; with several of one name, the one of `prefer` (the people the task is
  // about) when it is exactly one, else [null, who the matches are].
  findUser(text: string, prefer: readonly string[] = []): [string | null, string] {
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
    if (!hits.length) return [null, `Nobody in Slack is called "${t}".`];
    return pickUser(
      t,
      hits.map((u) => {
        const id = str(u['id']);
        return { id, ref: id, name: memberName(u), handle: str(u['name']), title: str(rec(u['profile'])['title']) };
      }),
      prefer,
    );
  }

  // [user id, ''] for the person with this email, else [null, why]; Slack's answer is kept as long as the people list.
  async userByEmail(email: string): Promise<[string | null, string]> {
    const key = email.trim().toLowerCase();
    const kept = this.byEmail.get(key);
    if (kept && Date.now() - kept.at <= 10 * MINUTE_MS) return kept.found;
    let found: [string | null, string];
    try {
      const res = await this.client.users.lookupByEmail({ email: key });
      const user = rec(res.user);
      found = str(user['id']) && !user['deleted'] ? [str(user['id']), ''] : [null, 'Nobody in Slack has that email.'];
    } catch (error) {
      const why = errorOf(error);
      if (why.includes('users_not_found')) found = [null, 'Nobody in Slack has that email.'];
      else if (why.includes('missing_scope'))
        return [
          null,
          'Slack will not look people up by email here (the app lacks users:read.email): use their name or id.',
        ];
      else return [null, `Slack could not look that email up (${why.slice(0, 80)}): use their name or id.`];
    }
    this.byEmail.set(key, { at: Date.now(), found });
    return found;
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
        .map(escapeRegExp)
        .join('|');
      this.tags = {
        from: everyone,
        ids,
        pattern: alts ? new RegExp(`(?<![\\w@/.+\\-])@(${alts})(?!\\w)`, 'gi') : null,
      };
    }
    return [this.tags.ids, this.tags.pattern];
  }

  // '@Riley Stone' -> '<@U…>' for a name one workspace member has; code, links, emails and ambiguous names stay.
  // '@Name (U…)', the way the agent reads a mention, is that person whatever the name.
  tagNames(text: string): string {
    if (!text.includes('@')) return text;
    const [ids, pattern] = this.nameIndex();
    const tag = (whole: string, said: string): string => {
      const who = ids.get(said.split(/\s+/).filter(Boolean).join(' ').toLowerCase());
      return who?.size === 1 ? `<@${[...who][0] ?? ''}>` : whole;
    };
    const tagged = (part: string): string => {
      const byId = part.replace(ID_MENTION, '<@$1>');
      return pattern ? byId.replace(pattern, tag) : byId;
    };
    const out: string[] = [];
    let at = 0;
    for (const kept of text.matchAll(UNTOUCHED)) {
      out.push(tagged(text.slice(at, kept.index)), kept[0]);
      at = kept.index + kept[0].length;
    }
    out.push(tagged(text.slice(at)));
    return out.join('');
  }

  ask(text: string | null | undefined): string {
    return this.readable(withoutMention(text, new Set([this.botUser(), this.ctx.policy.owner()])), true);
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

  contextKind(channel: string): ConversationKind {
    return this.isDm(channel) ? 'dm' : 'group';
  }

  nameForAgent(uid: string): string {
    return this.name(uid);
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
    void background.guarded(this.log, 'slack channel name', async () => {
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
    if (Date.now() - this.chans.at > 5 * MINUTE_MS) {
      this.chans.at = Date.now();
      void background.guarded(this.log, 'slack channel list', () => this.refreshChannels());
    }
    return this.chans.list;
  }

  async forgetChannels(): Promise<void> {
    this.chans.at = Date.now();
    await background.guarded(this.log, 'slack channel list', () => this.refreshChannels());
  }

  // Asked live, as an invite or a removal must count at once (a tag waiting for the invite starts within seconds).
  async botIn(channel: string): Promise<boolean> {
    try {
      const c = rec((await this.client.conversations.info({ channel })).channel);
      if (c['name']) this.names.set(channel, str(c['name']));
      return Boolean(c['is_member']) || Boolean(c['is_im']) || Boolean(c['is_mpim']); // a direct chat is found only when it is in it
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

  // A message link of this workspace (as pasted, maybe in <url|label>): a reply's carries its thread's ts.
  messageAt(link: string): [string, string, string] | null {
    const found = MESSAGE_LINK.exec(link.trim().replace(/^<|[|>].*$/g, ''));
    if (!found) return null;
    const [, host = '', channel = '', stamp = '', query = ''] = found;
    if (!this.workspaceUrl || host !== new URL(this.workspaceUrl).host) return null;
    const at = (digits: string): string => `${digits.slice(0, -6)}.${digits.slice(-6)}`;
    const ts = at(stamp);
    const root = new URLSearchParams(query).get('thread_ts');
    return [channel, ts, root && /^\d+\.\d+$/.test(root) ? root : ts];
  }

  // Slack markup -> plain text: <@U1> -> @name, <url|label> -> label (url). With `ids` (what the agent reads) a mention
  // keeps its id: @Omar Hejazi (U087YF7QHKR), so the agent can address that person exactly.
  readable(text: string | null | undefined, ids = false): string {
    return (text ?? '')
      .replace(/<@([A-Z0-9]+)>/g, (_m, id: string) => {
        const name = this.name(id);
        return ids && name !== id ? `@${name} (${id})` : `@${name}`;
      })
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
    sections = false, // mrkdwn sections from the start
  ): Promise<Json | null> {
    this.failedWhy = '';
    for (const legacy of sections ? [true] : [false, true]) {
      try {
        const body = this.blocks(md, null, legacy);
        const foot = this.blocks(null, note, legacy);
        const acts = items?.length ? [this.buttonsBlock(items)] : [];
        const b = noteBelow ? [...body, ...acts, ...foot] : [...body, ...foot, ...acts];
        return await call(b.length ? b : undefined, this.tagNames(text));
      } catch (error) {
        const why = errorOf(error);
        if (legacy || !why.includes('invalid_blocks')) {
          this.log.warn('slack send failed:', why);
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

  // Slack takes about 12000 characters of markdown in one message: a longer text goes as several, in order; the note and
  // buttons stay on the first, whose ts it returns (the card's message), and the rest follow in `thread` (or, when a new
  // thread starts here, in it); only the first is also sent to the channel (broadcast). null when the first fails; when
  // a later one fails the first is out, so its ts is returned and lastError() says how far it got (never sent again).
  async post(
    channel: string,
    thread: string | null,
    text: string,
    opts: PostOptions = {},
    opening = false,
  ): Promise<string | null> {
    const parts = opts.md ? split(opts.md, SLACK_PIECE) : [];
    if (parts.length > 1) {
      const { note: _note, buttons: _buttons, broadcast: _broadcast, ...rest } = opts;
      const first = await this.post(channel, thread, text, { ...opts, md: parts[0] ?? '' });
      if (!first) return null;
      for (const [i, md] of parts.slice(1).entries()) {
        if (!(await this.post(channel, thread ?? (opening ? first : null), md, { ...rest, md }))) {
          this.failedWhy = partly(i + 1, parts.length, this.failedWhy);
          return first;
        }
      }
      return first;
    }
    const r = await this.send(
      async (blocks, t) =>
        rec(
          await this.client.chat.postMessage({
            channel,
            // a card's words are in its blocks: a text beside them would be shown twice, so a notification reads the fallback
            ...(opts.color && blocks
              ? { attachments: [{ color: opts.color, fallback: t.slice(0, 3000), blocks }] }
              : { text: t.slice(0, 3000), ...(blocks ? { blocks: blocks as never } : {}) }),
            unfurl_links: false,
            ...(opts.previews ? {} : { unfurl_media: false }),
            ...(thread ? { thread_ts: thread } : {}),
            ...(opts.broadcast && thread ? { reply_broadcast: true } : {}),
          } as ChatPostMessageArguments),
        ),
      text,
      opts.md,
      opts.note,
      opts.buttons,
      opts.noteBelow,
      Boolean(opts.color), // a card (an attachment) holds sections
    );
    // a card Slack doesn't take goes as a plain message
    if (!r && opts.color && this.failedWhy.includes('invalid_')) {
      return this.post(channel, thread, text, { ...opts, color: null }, opening);
    }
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
    const ts = await this.post(channel, null, text, opts, true);
    return [ts, ts];
  }

  async update(
    channel: string,
    ts: string,
    text: string,
    opts: Omit<PostOptions, 'broadcast' | 'noteBelow' | 'previews'> = {},
  ): Promise<boolean> {
    // a text over one message was posted as several and only one ts is known: it is rewritten only as a card's first
    // part (firstPiece); any other edit fails loudly, never half done
    const long = opts.md ? split(opts.md, SLACK_PIECE) : [];
    if (long.length > 1 && !opts.firstPiece) {
      this.failedWhy = `too long to edit in place (over ${SLACK_PIECE} characters: it was sent as several messages)`;
      return false;
    }
    const md = long.length > 1 ? long[0] : opts.md;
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
      md,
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

  // A text over a caption went as messages of its own: it can't be written onto the files' message as a cut copy.
  async updateCaption(channel: string, ts: string, md: string): Promise<void> {
    const caption = toSlack(this.tagNames(md), Infinity);
    if (chars(caption) > CAPTION_MAX) {
      throw new Error(`too long for a caption (over ${CAPTION_MAX} characters): it goes as messages of its own`);
    }
    await this.client.chat.update({ channel, ts, text: caption });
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
          this.log.warn('not deleted:', channel, ts, why);
          return false;
        }
        const after = Number(rec(rec(error)['data'])['retryAfter'] ?? 3);
        await pause(after * SECOND_MS); // Slack's retryAfter is seconds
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
    // a caption Slack would cut goes first as messages of its own, then the files
    const long = Boolean(comment) && chars(toSlack(this.tagNames(comment ?? ''), Infinity)) > CAPTION_MAX;
    if (long && comment && !(await this.post(channel, thread, comment, { md: comment }))) {
      throw new Error(this.failedWhy || 'Slack refused the text');
    }
    if (long && PARTLY.test(this.failedWhy))
      this.log.warn('slack: the text of an upload went only partly:', this.failedWhy);
    const r = rec(
      await this.client.filesUploadV2({
        channel_id: channel,
        ...(thread ? { thread_ts: thread } : {}),
        ...(comment && !long ? { initial_comment: toSlack(this.tagNames(comment), CAPTION_MAX) } : {}),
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
          this.log.warn('files.info failed:', id, errorOf(error));
        }
      }
      if (i < SHARE_TRIES - 1) await pause(SHARE_EVERY);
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
        this.log.warn('upload not found:', errorOf(error).slice(0, 120));
        return '';
      }
      await pause(500 * (n + 1));
    }
    return '';
  }

  async findUpload(channel: string, since: string | number): Promise<string | null> {
    // a time (epoch ms) is Slack's oldest in seconds; a ts already is
    const oldest = (typeof since === 'number' ? since / SECOND_MS : Number(since)).toFixed(6);
    const res = await this.client.conversations.history({ channel, oldest, limit: 50 });
    const m = arr(res.messages).find((x) => x['files'] && x['user'] === this.botUser());
    return m ? str(m['ts']) : null;
  }

  // A Slack message -> the chat ThreadMessage, `native` the message itself.
  threadMessage(m: Json): ThreadMessage {
    const user = str(m['user']);
    const raw = str(m['text']);
    const me = Boolean(user) && user === this.botUser();
    const bot = this.botMessage(m) || me;
    const app = str(rec(m['bot_profile'])['name']);
    const who = (bot ? app : '') || (user ? this.name(user) : '') || app || str(m['username']) || 'An app';
    const subtype = typeof m['subtype'] === 'string' ? m['subtype'] : undefined;
    return {
      ts: str(m['ts']),
      user,
      name: who,
      text: this.ask(raw).trim(),
      raw_text: raw,
      files: arr(m['files']),
      bot,
      me,
      mentioned: raw.includes(`<@${this.botUser()}>`),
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
          const r = await client.conversations.replies({
            channel,
            ts,
            limit: CONTEXT.thread.read,
            ...(cursor ? { cursor } : {}),
          });
          out.push(...arr(r.messages));
          cursor = r.response_metadata?.next_cursor || undefined;
          if (r.has_more && cursor) continue;
          await this.warm(out);
          return out.map((m) => this.threadMessage(m));
        }
      } catch (error) {
        this.log.warn('thread unreadable:', channel, ts, errorOf(error).slice(0, 120));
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
    return Math.round(Number(msg.ts) * 1000); // a Slack ts is epoch seconds with a fraction
  }

  // [path here, ''] of one Slack file downloaded into <folder>, else ['', why not].
  async fetchFile(f: Json, folder: string): Promise<[string, string]> {
    return this.saveFile(f, folder, this.ctx.secret.required('bot-token.txt'), Infinity);
  }

  // One Slack file downloaded with `token` into <folder>; [path, ''] or ['', why not].
  private async saveFile(f: Json, folder: string, token: string, cap: number): Promise<[string, string]> {
    const url = str(f['url_private_download']) || str(f['url_private']);
    if (!url) return ['', 'Slack gave no link to it'];
    const fname = (str(f['name']) || str(f['id']) || 'file').replace(/[^\w.-]+/g, '_').slice(0, 80);
    const dir = join(this.ctx.files, folder);
    const id = str(f['id']) || url;
    let path = join(dir, fname);
    try {
      edge.sync(fs.mkdir(dir, { recursive: true }));
      const res = await edge.promise(
        request(url, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(60_000),
        }),
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      // Slack answers a token that may not read files with its sign-in page, status 200
      if ((res.headers.get('content-type') ?? '').startsWith('text/html') && !fname.endsWith('.html'))
        throw new Error('Slack gave its sign-in page: the token may not read files');
      const data = new Uint8Array(await res.arrayBuffer());
      if (data.length > cap)
        return ['', `it is ${Math.ceil(data.length / 1024 / 1024)} MB, over the ${cap / 1024 / 1024} MB it fetches`];
      // the same file again keeps its name; another of that name gets a suffix
      const taken = new Set(readdirSync(dir).filter((n) => this.saved.get(join(dir, n)) !== id));
      path = join(dir, freeName(fname, taken));
      this.saved.set(path, id);
      edge.sync(fs.writeReadable(path, data));
    } catch (error) {
      this.log.warn('file download failed:', fname, error);
      return ['', `couldn't download it: ${String(error instanceof Error ? error.message : error).slice(0, 100)}`];
    }
    return [path, ''];
  }

  // Whether the owner is in a conversation (their own token sees only the ones they are in, but a public channel they
  // have not joined is visible too, so is_member decides).
  private async ownerIn(owner: WebClient, id: string): Promise<boolean> {
    try {
      const c = rec(rec(await owner.conversations.info({ channel: id }))['channel']);
      return c['is_im'] === true || c['is_mpim'] === true || c['is_member'] === true || c['is_private'] === true;
    } catch {
      return false;
    }
  }

  // A file the agent saw in a search or history result (its id, or its link) fetched with the owner's own token into
  // <folder>, only when the owner is in a conversation it was shared in (or put it there themselves).
  async fetchRef(ref: string, folder: string): Promise<[string, string]> {
    const id = FILE_ID.exec(ref)?.[0];
    if (!id) return ['', 'that is neither a Slack file id (F…) nor a link to a file'];
    const owner = this.user;
    if (!owner) return ['', "the owner's Slack token isn't connected here, so their files can't be read"];
    let file: Json;
    try {
      file = rec(rec(await owner.files.info({ file: id }))['file']);
    } catch (error) {
      const why = errorOf(error);
      if (why.includes('missing_scope'))
        return ['', "the owner hasn't approved file access for the Slack app yet (user scope files:read)"];
      if (why.includes('file_not_found') || why.includes('file_deleted'))
        return ['', "it doesn't exist any more, or the owner can't see it"];
      return ['', `Slack refused it: ${why.slice(0, 100)}`];
    }
    if (file['is_deleted'] === true || file['mode'] === 'tombstone') return ['', 'it was deleted in Slack'];
    if (file['mode'] === 'hidden_by_limit')
      return ['', "Slack hides it: it is past the workspace's file history limit"];
    const where = [file['channels'], file['groups'], file['ims']].flatMap((l) => (Array.isArray(l) ? l.map(str) : []));
    let allowed = false;
    for (const c of where) allowed ||= await this.ownerIn(owner, c);
    if (!allowed) {
      const mine = str(file['user']) !== '' && str(file['user']) === str(rec(await this.ownerInfo(owner))['user_id']);
      if (!mine) return ['', "the owner isn't in a conversation this file was shared in"];
    }
    const size = Number(file['size'] || 0);
    if (size > OUTBOX_FILE_MAX)
      return ['', `it is ${Math.ceil(size / 1024 / 1024)} MB, over the ${OUTBOX_FILE_MAX_MB} MB it fetches`];
    return this.saveFile(file, folder, this.ctx.secret.optional('user-token.txt'), OUTBOX_FILE_MAX);
  }

  private async ownerInfo(owner: WebClient): Promise<Json> {
    try {
      return rec(await owner.auth.test());
    } catch {
      return {};
    }
  }

  async download(files: readonly Json[], folder: string): Promise<string[]> {
    const out: string[] = [];
    for (const f of files) {
      const [p] = await this.fetchFile(f, folder);
      if (p) out.push(`${this.ctx.agentFiles}/${folder}/${basename(p)}`);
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
      let who = (t.bot ? str(rec(m['bot_profile'])['name']) : '') || this.name(str(m['user']) || '?');
      if (t.bot && m['bot_id']) who += ' (app)';
      let text = str(m['text']);
      for (const a of arr(m['attachments'])) text += `\n${str(a['text']) || str(a['fallback'])}`;
      lines.push(`[${say(this.sentAt(t), 'stamp')}] ${who}: ${this.readable(text.trim(), true)}`);
      const got = folder ? await this.download(arr(m['files']), folder) : [];
      if (got.length) lines.push(`    attached: ${got.map((g) => basename(g)).join(', ')}`);
      // not downloaded: the ids the agent can fetch them by
      const seen = folder ? [] : arr(m['files']).filter((f) => str(f['id']));
      if (seen.length)
        lines.push(
          `    files (fetch by id): ${seen.map((f) => `${str(f['name']) || 'file'} [${str(f['id'])}]`).join(', ')}`,
        );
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
          limit: CONTEXT.thread.read,
          ...(since ? { oldest: since } : {}),
        });
        await this.warm(arr(r.messages));
        return arr(r.messages).map((m) => this.threadMessage(m));
      }
      const { span, read } = lookback(this.contextKind(channel));
      const oldest = (Number(triggerTs) - span / SECOND_MS).toFixed(6); // Slack's oldest is seconds
      const r = await this.client.conversations.history({
        channel,
        latest: triggerTs,
        oldest,
        inclusive: true,
        limit: read,
      });
      await this.warm(arr(r.messages));
      return arr(r.messages)
        .toReversed()
        .map((m) => this.threadMessage(m));
    } catch (error) {
      this.log.warn('context failed:', errorOf(error));
      return [];
    }
  }

  // --- connection and events ----------------------------------------------------------------------------------------

  async connect(): Promise<string> {
    const me = await this.client.auth.test();
    this.me = str(me.user_id);
    this.workspaceUrl = str(me.url);
    this.scopes['bot'] = str(rec(rec(me)['response_metadata'])['scopes'] ?? '') || null;
    const owner = this.ctx.policy.owner();
    if (owner) this.ownerDm = await this.openDm(owner);
    await background.guarded(this.log, 'slack people', () => this.refreshPeople());
    await background.guarded(this.log, 'slack channel list', () => this.refreshChannels());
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
        this.log.warn('user token check failed:', errorOf(error));
      }
    }
    const out: Problem[] = [];
    for (const [kind, granted] of tokens) {
      const missing = missingScopes(granted, kind);
      if (missing.length) {
        this.log.warn(`Slack ${kind} token is missing scopes:`, missing.join(', '));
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
    const tag = `<@${this.botUser()}>`;
    if (this.botMessage(now) || !str(now['text']).includes(tag) || str(old['text']).includes(tag)) return null;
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
      bot: this.botMessage(ev),
      native: ev,
    };
  }

  // Every message event: onChange first, then anyone's new words, once each, to the handler. An edit that adds the tag
  // counts as a new tagged message.
  async incoming(handler: OnMessage, event: Json, mentioned: boolean): Promise<void> {
    this.noticed(event);
    await this.warm([event, rec(event['message'])]);
    const edited = this.taggedByEdit(event);
    let ev = event;
    let tagged = mentioned;
    let once = str(event['ts']);
    if (edited) {
      this.log.info('tag added by an edit', str(event['channel']), str(edited['ts']));
      ev = edited;
      tagged = true;
      once = `${str(edited['ts'])}:tagged`;
    }
    if (this.botMessage(ev) || IGNORED.includes(str(ev['subtype']))) return;
    if (this.once(once)) await handler(this.message(ev, tagged));
  }

  onMessage(handler: OnMessage): void {
    this.handlers.push(handler);
    this.app.event('app_mention', async ({ event }) => {
      await background.guarded(this.log, 'slack mention', () => this.incoming(handler, rec(event), true));
    });
    this.app.event('message', async ({ event }) => {
      const ev = rec(event);
      await background.guarded(this.log, 'slack message', () =>
        this.incoming(handler, ev, str(ev['text']).includes(`<@${this.botUser()}>`)),
      );
    });
  }

  // Hand on a DM's messages since the companion's last reply, oldest first: ones it missed.
  async replay(channel: string): Promise<void> {
    const missed: Json[] = [];
    const recent = arr((await this.client.conversations.history({ channel, limit: 20 })).messages);
    await this.warm(recent);
    for (const m of recent) {
      if (this.botMessage(m) || m['user'] === this.botUser()) break;
      missed.push(m);
    }
    for (const m of missed.toReversed()) {
      for (const handler of this.handlers) {
        await this.incoming(
          handler,
          { ...m, channel, channel_type: 'im' },
          str(m['text']).includes(`<@${this.botUser()}>`),
        );
      }
    }
    this.log.info('replayed', channel, missed.length);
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
      thread: str(msg['thread_ts']) || str(rec(body['container'])['thread_ts']) || null,
    };
  }

  // A button: acknowledge the press, hand the handler an Action.
  onAction(matcher: Matcher, handler: OnAction): void {
    this.actions.push([matcher, handler]);
    this.app.action(matcher, async ({ ack, body }) => {
      await ack();
      await background.guarded(this.log, `slack action ${String(matcher)}`, () => handler(this.action(rec(body))));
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
