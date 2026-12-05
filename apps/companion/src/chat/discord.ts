// The Discord transport: discord.js for the gateway and the REST client, spoken to in Discord's own JSON (the raw
// dispatch packets in, REST calls out), modelled on the Slack transport: Discord keeps history, reports edits and
// deletions, and a thread is a real object.
// Ids: every channel id and user id handed to the core is "discord:<snowflake>" (qualify); the prefix is stripped only
// where Discord is called (rawId). Message ids and thread ids stay raw snowflakes. A snowflake is 64 bits and the core
// compares ts values with Number(): that rounds to 53 bits (the millisecond and 11 bits of the 22 below it), which is
// monotonic, so a message sent later never compares smaller; two messages of one channel within the same millisecond
// can compare equal, which the core reads as "not before" (no message is lost or reordered, and the bot's own sends
// are round trips apart). sentAt() reads the exact time from the snowflake; equality and lookups use the strings.
// Threads: in a server channel a task's thread is a real Discord thread started from the root message, its id the root
// message's id (post() sends into that channel; incoming messages of the thread arrive as channel = the parent,
// thread = the id). Where threads can't be made (permissions) and in DMs, which have none, a thread is the root of a
// reply chain (Discord's message_reference), found again by following references.
// Who may use it: any server where the owner is a member (a stranger adding the bot to a server is ignored) and any DM
// (anyone sharing a server with the bot can write to it: PUBLIC_BOT, so the core refuses strangers once each).
// Persisted (the companion store, `dc:` rows): the people seen, the stored values of long button ids, and which
// channel holds a message sent into a thread (so an edit after a restart finds it).
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { qualify, rawId } from '@agentlab/cluster';
import type { Channel } from '@agentlab/companion-store';
import type { Client } from 'discord.js';
import * as config from '../config.ts';
import { AGENT_FILES, DM_LINES, FILES, NAME, RECENT, RECENT_DM, TOKEN_FILES, log, ownerIn, secret } from '../config.ts';
import { guarded, later } from '../later.ts';
import type { Action, Button, Json, Message, ThreadMessage } from '../shapes.ts';
import { EMOJI, callsName, cap, freeName, head, emoji as shortcodes, withoutName } from '../text.ts';
import { say } from '../when.ts';
import * as fmt from './discord-format.ts';
import type { Matcher, OnAction, OnChange, OnMessage, Person, PostOptions, Problem, Transport } from './transport.ts';

export const MAX_UPLOAD = 10 * 1024 * 1024; // a file in a server without boosts (10 MiB); larger ones are skipped
export const MAX_DOWNLOAD = 100 * 1024 * 1024;
export const FILES_PER_MESSAGE = 10;
export const BUTTONS_PER_ROW = 5;
export const BUTTON_ROWS = 5;
export const CUSTOM_ID = 100;
export const LIMITS = {
  peopleMax: 3000,
  valuesMax: 4000,
  whereMax: 2000,
  rootsMax: 5000,
  seenMax: 500,
  pressesMax: 500,
};
const EPOCH = 1420070400000; // Discord's epoch (2015-01-01), in ms
const CDN = ['cdn.discordapp.com', 'media.discordapp.net'];
const SEND_TRIES = 3;

// Channel types (the API's numbers), permission bits and application flags.
const DM = 1;
const TEXT = [0, 5]; // a server text channel, an announcement channel
const THREADS = [10, 11, 12];
const VIEW = 1n << 10n;
const SEND = 1n << 11n;
const REACT = 1n << 6n;
const ATTACH = 1n << 15n;
const HISTORY = 1n << 16n;
const MAKE_THREADS = 1n << 35n;
const SEND_IN_THREADS = 1n << 38n;
const ADMIN = 1n << 3n;
const NEEDED: [bigint, string][] = [
  [VIEW, 'View Channels'],
  [SEND, 'Send Messages'],
  [SEND_IN_THREADS, 'Send Messages in Threads'],
  [MAKE_THREADS, 'Create Public Threads'],
  [HISTORY, 'Read Message History'],
  [ATTACH, 'Attach Files'],
  [REACT, 'Add Reactions'],
];
const CONTENT_INTENT = (1 << 18) | (1 << 19); // application flags: GATEWAY_MESSAGE_CONTENT, ..._LIMITED
const GONE_MARKERS = ['Unknown Message', 'Cannot edit a message authored by another user', 'Unknown Channel'];

export interface Call {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  route: string; // '/channels/1/messages'
  body?: Json;
  query?: Record<string, string>;
  files?: { name: string; data: Uint8Array }[];
}
export interface Packet {
  t: string;
  d: Json;
}
// Discord as the transport sees it: discord.js's gateway and REST client (DiscordJs), or a test's fake.
export interface Link {
  call(c: Call): Promise<unknown>;
  onPacket(fn: (p: Packet) => void): void;
  onState(fn: (up: boolean, why: string) => void): void;
  login(token: string): Promise<void>;
  destroy(): Promise<void>;
}
export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
export interface Store {
  storeAll(): Record<string, unknown>;
  storePut(values: Readonly<Record<string, unknown>>): void;
  storeDelete(keys: readonly string[]): void;
  event(kind: string, title: string, opts?: { detail?: unknown }): void;
}
export interface DiscordOptions {
  link?: Link;
  fetch?: Fetcher; // the HTTP client of attachment downloads
  token?: string;
  store?: Store;
  files?: string; // where downloads are saved (FILES)
}

export class DiscordError extends Error {
  readonly status: number;
  readonly code: number;
  constructor(message: string, status = 0, code = 0) {
    super(message);
    this.name = 'DiscordError';
    this.status = status;
    this.code = code;
  }
}

// discord.js, loaded when first used: the gateway with the intents the bot needs (Guilds, GuildMessages, DirectMessages
// and the privileged MessageContent; no reaction or member events are read), its REST client with the bot token.
export class DiscordJs implements Link {
  private client: Client | null = null;
  private packets: ((p: Packet) => void)[] = [];
  private states: ((up: boolean, why: string) => void)[] = [];

  private readonly token: () => string;

  constructor(token: () => string) {
    this.token = token;
  }

  private async boot(): Promise<Client> {
    if (this.client) return this.client;
    const { Client, Events, GatewayIntentBits, Partials } = await import('discord.js');
    const client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.DirectMessages,
      ],
      partials: [Partials.Channel, Partials.Message],
    });
    client.rest.setToken(this.token());
    client.on(Events.Raw, (packet: { t: string | null; d: unknown }) => {
      if (packet.t && typeof packet.d === 'object')
        for (const fn of this.packets) fn({ t: packet.t, d: packet.d as Json });
    });
    client.on(Events.ClientReady, () => {
      this.state(true, '');
    });
    client.on(Events.ShardResume, () => {
      this.state(true, '');
    });
    client.on(Events.ShardDisconnect, (event) => {
      this.state(false, `closed (${event.code})`);
    });
    client.on(Events.ShardError, (error) => {
      this.state(false, error.message);
    });
    this.client = client;
    return client;
  }

  async call(c: Call): Promise<unknown> {
    const { rest } = await this.boot();
    const opts = {
      ...(c.body ? { body: c.body } : {}),
      ...(c.query ? { query: new URLSearchParams(c.query) } : {}),
      ...(c.files ? { files: c.files.map((f) => ({ name: f.name, data: f.data })) } : {}),
    };
    switch (c.method) {
      case 'GET':
        return rest.get(c.route as `/${string}`, opts);
      case 'POST':
        return rest.post(c.route as `/${string}`, opts);
      case 'PUT':
        return rest.put(c.route as `/${string}`, opts);
      case 'PATCH':
        return rest.patch(c.route as `/${string}`, opts);
      case 'DELETE':
        return rest.delete(c.route as `/${string}`, opts);
    }
  }

  onPacket(fn: (p: Packet) => void): void {
    this.packets.push(fn);
  }

  onState(fn: (up: boolean, why: string) => void): void {
    this.states.push(fn);
  }

  private state(up: boolean, why: string): void {
    for (const fn of this.states) fn(up, why);
  }

  async login(token: string): Promise<void> {
    await (await this.boot()).login(token);
  }

  async destroy(): Promise<void> {
    await this.client?.destroy();
    this.client = null;
  }
}

interface Chan {
  id: string;
  type: number;
  name: string;
  parent: string; // a thread's channel
  guild: string;
  overwrites: Json[];
}
interface Guild {
  id: string;
  name: string;
  owner: string;
  roles: Map<string, bigint>; // role id -> permissions
  mine: string[]; // the bot's roles
}
interface PersonRow {
  id: string;
  name: string;
  username: string;
  avatar: string; // the avatar hash
  guilds: string[]; // the trusted servers they were seen in
}
type Job = () => Promise<void>;

function rec(v: unknown): Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Json) : {};
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : '';
}

function arr(v: unknown): Json[] {
  return Array.isArray(v) ? v.map(rec) : [];
}

function now(): number {
  return Date.now() / 1000;
}

// Snowflake order, exact (strings of different length compare as numbers).
export function cmp(a: string, b: string): number {
  const x = BigInt(a || '0');
  const y = BigInt(b || '0');
  return x < y ? -1 : x > y ? 1 : 0;
}

// When a snowflake was made, in epoch seconds.
export function seconds(id: string): number {
  return /^\d+$/.test(id) ? Number((BigInt(id) >> 22n) + BigInt(EPOCH)) / 1000 : 0;
}

// The smallest snowflake of an epoch time (seconds).
export function snowflake(sec: number): string {
  return String((BigInt(Math.max(0, Math.round(sec * 1000) - EPOCH)) << 22n) | 0n);
}

export class DiscordTransport implements Transport {
  readonly APP = 'Discord' as const;
  readonly ACTS_AS_OWNER = false;
  readonly HISTORY = true; // messages are fetched from Discord
  readonly KNOWS_DELETIONS = true; // Discord reports a deletion, and a deleted message is gone from a fetch
  readonly PUBLIC_BOT = true; // anyone sharing a server with the bot can write to it
  readonly TOPICS = false; // a DM has no threads: a task's thread is a reply chain there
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
  readonly GONE = GONE_MARKERS;

  readonly limits = { ...LIMITS }; // a test lowers them
  private readonly link_: Link;
  private readonly http: Fetcher;
  private readonly store: Store;
  private readonly files: string;
  private tokenValue: string;

  me: { id: string; name: string } | null = null;
  private handlers: OnMessage[] = [];
  private watchers: OnChange[] = [];
  readonly actions: [Matcher, OnAction][] = [];
  private readonly chans = new Map<string, Chan>(); // channel id -> what is known of it (threads too)
  private readonly guilds = new Map<string, Guild>();
  private readonly trust = new Map<string, [boolean, number]>(); // guild -> [the owner is in it, when read]
  private readonly dms = new Set<string>(); // channel ids of DMs
  private list: { at: number; channels: Channel[] } = { at: 0, channels: [] };
  private ownerDm = '';
  readonly people = new Map<string, PersonRow>();
  readonly values = new Map<string, [string, string]>(); // button id -> [action, value]
  readonly where = new Map<string, string>(); // message id -> the thread channel holding it (when not its parent)
  private readonly roots = new Map<string, string>(); // 'channel message' -> the root of its reply chain
  private readonly real = new Map<string, boolean>(); // 'channel thread' -> is it a Discord thread
  private seen: string[] = [];
  private presses: string[] = [];
  private chain: Promise<unknown> = Promise.resolve();
  private readonly dirty = new Set<string>();
  private flushedAt = 0;
  loaded = false;
  private up = false;
  private downWhy = '';
  private failedWhy = '';
  private flags: number | null = null; // the application's flags (intents granted)
  private readonly saved = new Map<string, string>(); // downloaded path -> its attachment id

  constructor(opts: DiscordOptions = {}) {
    this.tokenValue = opts.token ?? '';
    this.link_ = opts.link ?? new DiscordJs(() => this.token());
    this.http = opts.fetch ?? ((url, init) => fetch(url, init));
    this.store = opts.store ?? config.COMP;
    this.files = opts.files ?? FILES;
    this.link_.onPacket((p) => {
      this.run(p);
    });
    this.link_.onState((up, why) => {
      this.up = up;
      this.downWhy = up ? '' : why;
    });
  }

  // Forget everything but the registered handlers (a test's fresh start); the next use reads the store again.
  reset(): void {
    this.me = null;
    for (const m of [this.chans, this.guilds, this.trust, this.people, this.values, this.where, this.roots, this.real])
      m.clear();
    this.dms.clear();
    this.saved.clear();
    this.dirty.clear();
    this.list = { at: 0, channels: [] };
    this.ownerDm = '';
    this.seen = [];
    this.presses = [];
    this.flushedAt = 0;
    this.loaded = false;
    this.up = false;
    this.downWhy = '';
    this.failedWhy = '';
    this.flags = null;
  }

  private token(): string {
    if (!this.tokenValue) this.tokenValue = secret(TOKEN_FILES['discord'] ?? 'discord-bot-token.txt');
    return this.tokenValue;
  }

  // Text for a log line or an error, never holding the bot token.
  scrub(text: unknown): string {
    let s = text instanceof Error ? text.message : String(text);
    try {
      s = s.replaceAll(this.token(), '<token>');
    } catch {
      // no token file: nothing to hide
    }
    return s;
  }

  // One REST call; throws DiscordError (status, Discord's own code).
  async call(method: Call['method'], route: string, extra: Omit<Call, 'method' | 'route'> = {}): Promise<unknown> {
    try {
      return await this.link_.call({ method, route, ...extra });
    } catch (error) {
      const e = rec(error);
      throw new DiscordError(this.scrub(error), Number(e['status'] ?? 0) || 0, Number(e['code'] ?? 0) || 0);
    }
  }

  private async get(route: string, query?: Record<string, string>): Promise<Json> {
    return rec(await this.call('GET', route, query ? { query } : {}));
  }

  private async list_(route: string, query?: Record<string, string>): Promise<Json[]> {
    return arr(await this.call('GET', route, query ? { query } : {}));
  }

  // --- persisted state ------------------------------------------------------------------------------------------------

  load(): void {
    if (this.loaded) return;
    this.loaded = true;
    let rows: Record<string, unknown>;
    try {
      rows = Object.fromEntries(Object.entries(this.store.storeAll()).filter(([k]) => k.startsWith('dc:')));
    } catch (error) {
      log.warn('discord state unavailable:', String(error).slice(0, 80));
      return;
    }
    for (const [k, v] of Object.entries(rec(rows['dc:people']))) this.people.set(k, v as PersonRow);
    for (const [k, v] of Object.entries(rec(rows['dc:values']))) this.values.set(k, v as [string, string]);
    for (const [k, v] of Object.entries(rec(rows['dc:where']))) this.where.set(k, str(v));
  }

  flush(force = false): void {
    if (!this.dirty.size) return;
    if (!force && now() - this.flushedAt < 3) return;
    const items: Json = {};
    if (this.dirty.has('people')) items['dc:people'] = Object.fromEntries(this.people);
    if (this.dirty.has('values')) items['dc:values'] = Object.fromEntries(this.values);
    if (this.dirty.has('where')) items['dc:where'] = Object.fromEntries(this.where);
    const payload = JSON.parse(JSON.stringify(items)) as Json;
    this.dirty.clear();
    this.flushedAt = now();
    try {
      this.store.storePut(payload);
    } catch (error) {
      log.warn('discord state not saved:', String(error).slice(0, 80));
    }
  }

  private inThread(mid: string, channel: string): void {
    if (this.where.get(mid) === channel) return;
    this.where.delete(mid);
    this.where.set(mid, channel);
    cap(this.where, this.limits.whereMax);
    this.dirty.add('where');
  }

  // --- ids ----------------------------------------------------------------------------------------------------------

  private cid(raw: string): string {
    return qualify('discord', raw);
  }

  private ownerRaw(): string {
    return rawId(ownerIn('discord'));
  }

  private changed(channel: string, ts: string | null | undefined): void {
    for (const fn of this.watchers) {
      try {
        fn(channel, ts ?? '');
      } catch (error) {
        log.warn('change watcher failed:', this.scrub(error));
      }
    }
  }

  onChange(fn: OnChange): void {
    this.watchers.push(fn);
  }

  // --- connection ---------------------------------------------------------------------------------------------------

  async connect(): Promise<string> {
    this.load();
    const me = await this.get('/users/@me');
    this.me = { id: str(me['id']), name: str(me['global_name']) || str(me['username']) || NAME };
    try {
      this.flags = Number(rec(await this.get('/applications/@me'))['flags'] ?? 0) || 0;
    } catch (error) {
      log.warn('discord application unreadable:', this.scrub(error).slice(0, 80));
    }
    const owner = this.ownerRaw();
    if (owner) {
      try {
        this.see(await this.get(`/users/${owner}`), {}, ''); // their name, for what the core says about them
      } catch (error) {
        log.warn('discord: the owner is unreadable:', this.scrub(error).slice(0, 80));
      }
      try {
        this.ownerDm = await this.openRaw(owner);
      } catch (error) {
        log.warn("discord: can't open the owner's DM (they share no server with the bot?):", this.scrub(error));
      }
    }
    await guarded('discord channel list', () => this.refreshChannels());
    return this.workspace();
  }

  workspace(): string {
    return 'https://discord.com/channels/@me';
  }

  // What the bot's setup lacks: the privileged Message Content intent (without it message text arrives empty), the
  // permissions of the invite in each server, a snowflake for the owner.
  checkSetup(): Promise<Problem[]> {
    const out: Problem[] = [];
    if (this.flags !== null && !(this.flags & CONTENT_INTENT)) {
      out.push([
        'The Message Content intent is off for the Discord bot, so it cannot read what people write in servers (it only sees its own mentions)',
        'Turn on Message Content Intent under Bot → Privileged Gateway Intents in the Discord Developer Portal, then restart the companion.',
      ]);
    }
    for (const g of this.guilds.values()) {
      if (!this.trusted(g.id)) continue;
      const have = this.basePerms(g);
      const missing = NEEDED.filter(([bit]) => !(have & ADMIN) && !(have & bit)).map(([, name]) => name);
      if (missing.length) {
        out.push([
          `The Discord bot is missing permissions in ${g.name}: ${missing.join(', ')}`,
          'Give its role these permissions (Server Settings → Roles), or invite it again with the permissions of the setup link.',
        ]);
      }
    }
    if (!/^\d{15,21}$/.test(this.ownerRaw())) {
      out.push([
        "The owner is not a Discord user id, so the bot can't tell who the owner is",
        "Put the owner's user id (a long number: Developer Mode, right-click their name, Copy User ID) in discord-owner.txt.",
      ]);
    }
    return Promise.resolve(out);
  }

  // Log in and wait until the gateway is ready; discord.js reconnects itself after that.
  async serve(): Promise<void> {
    this.load();
    try {
      await this.link_.login(this.token());
    } catch (error) {
      this.downWhy = this.scrub(error).slice(0, 200);
      throw new Error(this.downWhy, { cause: error });
    }
    for (let i = 0; i < 300 && !this.up; i++) await Bun.sleep(100);
    if (!this.up) this.downWhy = this.downWhy || 'the gateway did not become ready';
  }

  async close(): Promise<void> {
    this.up = false;
    this.flush(true);
    await this.link_.destroy();
  }

  connected(): boolean {
    return this.up;
  }

  // Can it write to the owner first: a DM with them is open (they share a server with the bot).
  paired(): boolean {
    return this.ownerDm !== '';
  }

  pairingDetail(): string {
    return this.ownerDm
      ? ''
      : 'Discord only lets a bot message someone who shares a server with it: add the bot to one of yours.';
  }

  connectionError(): string {
    return this.downWhy;
  }

  // The gateway re-sends nothing a restart missed: read a DM's messages since the bot's last one and hand them on.
  async replay(channel: string): Promise<void> {
    const ch = rawId(channel);
    const missed: Json[] = [];
    for (const m of await this.list_(`/channels/${ch}/messages`, { limit: '20' })) {
      if (this.isMine(rec(m['author']))) break;
      missed.push(m);
    }
    for (const m of missed.reverse()) {
      const job = await this.ingest('MESSAGE_CREATE', { ...m, channel_id: ch });
      if (job) await job();
    }
    log.info('replayed', channel, missed.length);
  }

  private isMine(author: Json): boolean {
    return Boolean(this.me) && str(author['id']) === this.me?.id;
  }

  // --- incoming -----------------------------------------------------------------------------------------------------

  onMessage(handler: OnMessage): void {
    this.handlers.push(handler);
  }

  onAction(matcher: Matcher, handler: OnAction): void {
    this.actions.push([matcher, handler]);
  }

  // A gateway packet, in order: what it makes is run in the background.
  private run(p: Packet): void {
    this.chain = this.chain
      .then(() => this.ingest(p.t, p.d))
      .then((job) => {
        if (job) later('discord handler', async () => this.guard(job));
      })
      .catch((error: unknown) => {
        log.warn('discord packet dropped:', this.scrub(error));
      });
  }

  private async guard(job: Job): Promise<void> {
    try {
      await job();
    } catch (error) {
      throw new Error(this.scrub(error), { cause: error });
    }
  }

  // Process one packet and wait for its handlers (what the gateway loop does, minus running them in the background).
  async handlePacket(p: Packet): Promise<void> {
    const job = await this.ingest(p.t, p.d);
    if (job) await job();
  }

  // Record a packet; the job that calls the registered handlers, or null.
  async ingest(t: string, d: Json): Promise<Job | null> {
    this.load();
    switch (t) {
      case 'READY':
        this.up = true;
        this.downWhy = '';
        this.me ??= { id: str(rec(d['user'])['id']), name: str(rec(d['user'])['username']) || NAME };
        return null;
      case 'GUILD_CREATE':
        this.seeGuild(d);
        return null;
      case 'GUILD_DELETE':
        this.guilds.delete(str(d['id']));
        this.trust.delete(str(d['id']));
        this.list.at = 0;
        return null;
      case 'CHANNEL_CREATE':
      case 'CHANNEL_UPDATE':
      case 'THREAD_CREATE':
      case 'THREAD_UPDATE':
        this.seeChan(d);
        this.list.at = 0;
        return null;
      case 'CHANNEL_DELETE':
      case 'THREAD_DELETE':
        this.chans.delete(str(d['id']));
        this.list.at = 0;
        return null;
      case 'MESSAGE_CREATE':
        return this.onCreate(d, false);
      case 'MESSAGE_UPDATE':
        return this.onUpdate(d);
      case 'MESSAGE_DELETE':
        await this.onDelete(d);
        return null;
      case 'INTERACTION_CREATE':
        return this.onPress(d);
      default:
        return null;
    }
  }

  private seeGuild(d: Json): void {
    const id = str(d['id']);
    const roles = new Map<string, bigint>(
      arr(d['roles']).map((r) => [str(r['id']), BigInt(str(r['permissions']) || '0')]),
    );
    const mine = arr(d['members']).find((m) => str(rec(m['user'])['id']) === this.me?.id);
    this.guilds.set(id, {
      id,
      name: str(d['name']),
      owner: str(d['owner_id']),
      roles,
      mine: Array.isArray(mine?.['roles']) ? (mine['roles'] as unknown[]).map(str) : (this.guilds.get(id)?.mine ?? []),
    });
    for (const c of [...arr(d['channels']), ...arr(d['threads'])]) this.seeChan({ ...c, guild_id: id });
    this.list.at = 0;
  }

  private seeChan(c: Json): Chan {
    const chan: Chan = {
      id: str(c['id']),
      type: Number(c['type'] ?? 0),
      name: str(c['name']),
      parent: THREADS.includes(Number(c['type'] ?? 0)) ? str(c['parent_id']) : '',
      guild: str(c['guild_id']),
      overwrites: arr(c['permission_overwrites']),
    };
    if (chan.type === DM) this.dms.add(chan.id);
    this.chans.set(chan.id, chan);
    return chan;
  }

  // What is known of a channel id, else asked (one request).
  private async chan(id: string): Promise<Chan | null> {
    const known = this.chans.get(id);
    if (known) return known;
    try {
      return this.seeChan(await this.get(`/channels/${id}`));
    } catch {
      return null;
    }
  }

  // Is the owner a member of this server? Read when first needed, again every ten minutes (two when they weren't).
  private async ownerHere(guild: string): Promise<boolean> {
    const known = this.trust.get(guild);
    if (known && now() - known[1] < (known[0] ? 600 : 120)) return known[0];
    const owner = this.ownerRaw();
    if (!owner) return false;
    try {
      await this.get(`/guilds/${guild}/members/${owner}`);
      this.trust.set(guild, [true, now()]);
    } catch (error) {
      const status = error instanceof DiscordError ? error.status : 0;
      if (status === 404) this.trust.set(guild, [false, now()]);
      else return known?.[0] ?? false; // unknown: what it was
    }
    return this.trust.get(guild)?.[0] ?? false;
  }

  private trusted(guild: string): boolean {
    return this.trust.get(guild)?.[0] ?? false;
  }

  // Where a message belongs: the channel as the core knows it, its thread (a Discord thread, else the root of its reply
  // chain), whether it is a DM; null for a server that doesn't count.
  private async place(
    channelId: string,
    ref: string,
    hint: Json | null,
  ): Promise<{ channel: string; thread: string | null; dm: boolean } | null> {
    const chan = await this.chan(channelId);
    if (!chan) return null;
    if (chan.type === DM)
      return { channel: channelId, thread: ref ? await this.rootOf(channelId, ref, hint) : null, dm: true };
    if (!(await this.ownerHere(chan.guild))) return null;
    if (THREADS.includes(chan.type)) {
      this.real.set(`${chan.parent} ${chan.id}`, true);
      return { channel: chan.parent, thread: chan.id, dm: false };
    }
    return { channel: channelId, thread: ref ? await this.rootOf(channelId, ref, hint) : null, dm: false };
  }

  // The root of the reply chain a message belongs to (the message itself when it replies to nothing).
  private async rootOf(channel: string, mid: string, hint: Json | null = null): Promise<string> {
    const path: string[] = [];
    let at = mid;
    let msg: Json | null = hint;
    let root = '';
    for (let i = 0; i < 12 && !root; i++) {
      const known = this.roots.get(`${channel} ${at}`);
      if (known) {
        root = known;
        break;
      }
      path.push(at);
      if (!msg || str(msg['id']) !== at) {
        try {
          msg = await this.get(`/channels/${channel}/messages/${at}`);
        } catch {
          root = at; // gone: the chain starts here
          break;
        }
      }
      const up = str(rec(msg['message_reference'])['message_id']);
      if (!up) root = at;
      else {
        msg = str(rec(msg['referenced_message'])['id']) === up ? rec(msg['referenced_message']) : null;
        at = up;
      }
    }
    root ||= at;
    for (const p of path) this.roots.set(`${channel} ${p}`, root);
    cap(this.roots, this.limits.rootsMax);
    return root;
  }

  private see(author: Json, member: Json, guild: string): void {
    const id = str(author['id']);
    if (!id || author['bot'] || id === this.me?.id) return;
    const old = this.people.get(id);
    const name = str(member['nick']) || str(author['global_name']) || str(author['username']) || id;
    const guilds = old?.guilds ?? [];
    const next: PersonRow = {
      id,
      name,
      username: str(author['username']),
      avatar: str(author['avatar']),
      guilds: guild && !guilds.includes(guild) ? [...guilds, guild].slice(-20) : guilds,
    };
    if (old && Bun.deepEquals(old, next)) return;
    this.people.set(id, next);
    const owner = this.ownerRaw();
    for (const k of this.people.keys()) {
      if (this.people.size <= this.limits.peopleMax) break;
      if (k !== owner) this.people.delete(k);
    }
    this.dirty.add('people');
  }

  // First sight of `id` in a bounded list of recent ones.
  private fresh(list: string[], id: string, max: number): boolean {
    if (list.includes(id)) return false;
    list.push(id);
    list.splice(0, Math.max(0, list.length - max));
    return true;
  }

  private once(id: string): boolean {
    return this.fresh(this.seen, id, this.limits.seenMax);
  }

  private tags(raw: string, d: Json): boolean {
    const me = this.me?.id ?? '';
    return (
      Boolean(me) &&
      (raw.includes(`<@${me}>`) ||
        raw.includes(`<@!${me}>`) ||
        arr(d['mentions']).some((u) => str(u['id']) === me) ||
        str(rec(rec(d['referenced_message'])['author'])['id']) === me ||
        callsName(raw, config.callName('discord')))
    );
  }

  private filesOf(d: Json): Json[] {
    return arr(d['attachments']).map((a) => ({
      discord_attachment: str(a['url']),
      id: str(a['id']),
      name: str(a['filename']),
      size: Number(a['size'] ?? 0) || 0,
      mimetype: str(a['content_type']),
    }));
  }

  // A new message -> the job that hands it to the handlers; null for the bot's own and other bots', system messages,
  // one already handed on (unless `edit`: an edit that adds the tag), and servers that don't count.
  private async onCreate(d: Json, edit: boolean): Promise<Job | null> {
    const author = rec(d['author']);
    const id = str(d['id']);
    if (!id || !author['id'] || author['bot'] || d['webhook_id'] || this.isMine(author)) return null;
    if (![0, 19].includes(Number(d['type'] ?? 0))) return null;
    const channelId = str(d['channel_id']);
    const ref = str(rec(d['message_reference'])['message_id']);
    const place = await this.place(channelId, ref, rec(d['referenced_message']));
    if (!place) return null;
    const guild = this.chans.get(channelId)?.guild ?? '';
    this.see(author, rec(d['member']), guild);
    if (place.dm) this.dms.add(channelId);
    if (channelId !== place.channel) this.inThread(id, channelId);
    const raw = str(d['content']);
    const channel = this.cid(place.channel);
    this.changed(channel, place.thread ?? id);
    this.flush();
    if (!this.once(edit ? `${id}:tagged` : id)) return null;
    const mentioned = this.tags(raw, d);
    if (mentioned && !edit) this.once(`${id}:tagged`); // an edit that keeps the tag is not a new message
    const msg: Message = {
      channel,
      ts: id,
      thread: place.thread,
      user: this.cid(str(author['id'])),
      text: this.ask(raw).trim(),
      raw_text: raw,
      files: this.filesOf(d),
      mentioned,
      dm: place.dm,
      bot: false,
      native: null,
    };
    if (!msg.text && !msg.files.length) return null;
    return async () => {
      for (const h of this.handlers) await h(msg);
    };
  }

  // An edit: onChange for its thread; one that adds the bot's tag counts as a new tagged message.
  private async onUpdate(d: Json): Promise<Job | null> {
    if (!rec(d['author'])['id']) return null; // an embed resolving, no edit of the words
    const channelId = str(d['channel_id']);
    const chan = await this.chan(channelId);
    if (!chan) return null;
    const thread = THREADS.includes(chan.type)
      ? chan.id
      : str(rec(d['message_reference'])['message_id']) || str(d['id']);
    this.changed(this.cid(chan.parent || channelId), thread);
    if (!this.tags(str(d['content']), d) || this.seen.includes(`${str(d['id'])}:tagged`)) return null;
    log.info('tag added by an edit', channelId, str(d['id']));
    return this.onCreate(d, true);
  }

  private async onDelete(d: Json): Promise<void> {
    const channelId = str(d['channel_id']);
    const chan = await this.chan(channelId);
    if (!chan) return;
    this.changed(this.cid(chan.parent || channelId), THREADS.includes(chan.type) ? chan.id : str(d['id']));
  }

  // --- buttons ------------------------------------------------------------------------------------------------------

  // custom_id (max 100 characters): 'action|value', or '#id' for a stored (action, value) when it doesn't fit.
  data(action: string, value: unknown): string {
    const val = str(value);
    const raw = `${action}|${val}`;
    if (raw.length <= CUSTOM_ID && !raw.startsWith('#')) return raw;
    const key = `#${createHash('sha256').update(raw).digest('base64url').slice(0, 11)}`;
    this.values.delete(key);
    this.values.set(key, [action, val]);
    cap(this.values, this.limits.valuesMax);
    this.dirty.add('values');
    return key;
  }

  // [action, value], or null for a stored value that is gone.
  decode(data: string): [string, string] | null {
    if (data.startsWith('#')) {
      const stored = this.values.get(data);
      return stored ? [stored[0], stored[1]] : null;
    }
    const at = data.indexOf('|');
    return at < 0 ? [data, ''] : [data.slice(0, at), data.slice(at + 1)];
  }

  // Buttons -> action rows (5 buttons a row, 5 rows): the style of Slack's primary/danger, else grey.
  components(buttons: readonly Button[] | null | undefined): Json[] {
    const items = (buttons ?? []).slice(0, BUTTONS_PER_ROW * BUTTON_ROWS).map(([action, label, value, style]) => ({
      type: 2,
      style: style === 'primary' ? 1 : style === 'danger' ? 4 : 2,
      label: head(shortcodes(label).trim() || '·', 80),
      custom_id: this.data(action, value),
    }));
    const rows: Json[] = [];
    for (let i = 0; i < items.length; i += BUTTONS_PER_ROW) {
      rows.push({ type: 1, components: items.slice(i, i + BUTTONS_PER_ROW) });
    }
    return rows;
  }

  private async onPress(d: Json): Promise<Job | null> {
    if (Number(d['type']) !== 3) return null;
    const id = str(d['id']);
    if (!this.fresh(this.presses, id, this.limits.pressesMax)) return null;
    const decoded = this.decode(str(rec(d['data'])['custom_id']));
    const msg = rec(d['message']);
    const channelId = str(d['channel_id']) || str(msg['channel_id']);
    const guild = str(d['guild_id']);
    if (guild && !(await this.ownerHere(guild))) return null;
    const user = rec(rec(d['member'])['user'])['id'] ? rec(rec(d['member'])['user']) : rec(d['user']);
    this.see(user, rec(d['member']), guild);
    try {
      // acknowledge at once so the button stops spinning: an update of nothing, or a word that it has expired
      await this.call('POST', `/interactions/${id}/${str(d['token'])}/callback`, {
        body: decoded ? { type: 6 } : { type: 4, data: { content: 'This button has expired.', flags: 64 } },
      });
    } catch (error) {
      log.warn('discord: could not answer the button press:', this.scrub(error));
    }
    if (!decoded) return null;
    const ref = str(rec(msg['message_reference'])['message_id']);
    const place = await this.place(channelId, ref, rec(msg['referenced_message']));
    if (!place) return null;
    const action: Action = {
      action: decoded[0],
      value: decoded[1],
      user: this.cid(str(user['id'])),
      channel: this.cid(place.channel),
      ts: str(msg['id']),
      thread: place.thread,
    };
    return async () => {
      for (const [matcher, handler] of this.actions) {
        const hit =
          typeof matcher === 'string'
            ? matcher === action.action
            : new RegExp(`^(?:${matcher.source})`, matcher.flags.replace('g', '')).test(action.action);
        if (hit) {
          await handler(action);
          return;
        }
      }
      log.warn('discord: no handler for button', action.action);
    };
  }

  // --- people and places --------------------------------------------------------------------------------------------

  botUser(): string {
    return this.me ? this.cid(this.me.id) : '';
  }

  name(uid: string): string {
    const id = rawId(uid);
    return this.people.get(id)?.name || (id === this.me?.id ? this.me.name : id);
  }

  avatar(uid: string): string {
    const p = this.people.get(rawId(uid));
    return p?.avatar ? `https://cdn.discordapp.com/avatars/${p.id}/${p.avatar}.png?size=64` : '';
  }

  mention(uid: string): string {
    return `<@${rawId(uid)}>`;
  }

  // The people who write where the bot is (in a server the owner is in) or were given access: who the owner may mean.
  private colleagueRows(): PersonRow[] {
    const given = new Set(config.accessList().map(rawId));
    const owner = this.ownerRaw();
    return [...this.people.values()].filter(
      (p) => p.id !== owner && (given.has(p.id) || p.guilds.some((g) => this.trusted(g))),
    );
  }

  colleagues(): Person[] {
    return this.colleagueRows()
      .map((p) => ({
        id: this.cid(p.id),
        name: p.username && p.username !== p.name ? `${p.name} (@${p.username})` : p.name,
        avatar: this.avatar(p.id),
      }))
      .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  }

  // [user id, ''] for a name, @username, <@id> mention or id; [null, why] when no one or several match.
  findUser(text: string): [string | null, string] {
    const t = (text || '').trim();
    const m = /^<@!?(\d{15,21})>$/.exec(t) ?? /^@?(\d{15,21})$/.exec(t) ?? /^discord:(\d{15,21})$/.exec(t);
    if (m?.[1]) return [this.cid(m[1]), ''];
    const want = t.replace(/^@+/, '').toLowerCase();
    const people = this.colleagueRows();
    let hits = people.filter((p) => want === p.name.toLowerCase() || want === p.username.toLowerCase());
    if (!hits.length)
      hits = people.filter(
        (p) => want && (p.name.toLowerCase().includes(want) || p.username.toLowerCase().includes(want)),
      );
    if (hits.length === 1) return [this.cid(hits[0]?.id ?? ''), ''];
    if (!hits.length) return [null, `Nobody on Discord is called "${t}" (people show up once they write where I am).`];
    const some = hits
      .slice(0, 5)
      .map((p) => p.name)
      .join(', ');
    return [null, `"${t}" matches ${hits.length} people (${some}); be more specific.`];
  }

  dmOwner(): string {
    return this.ownerDm ? this.cid(this.ownerDm) : '';
  }

  private async openRaw(uid: string): Promise<string> {
    const r = rec(await this.call('POST', '/users/@me/channels', { body: { recipient_id: uid } }));
    const id = str(r['id']);
    if (!id) throw new Error('Discord gave no DM channel');
    this.seeChan({ ...r, type: DM });
    return id;
  }

  // The person's DM channel. Throws when Discord won't: a bot may write only to someone who shares a server with it.
  async openDm(uid: string): Promise<string> {
    try {
      return this.cid(await this.openRaw(rawId(uid)));
    } catch (error) {
      throw new Error(`${this.name(uid)} shares no server with the bot, or has DMs closed, so it can't message them`, {
        cause: error,
      });
    }
  }

  isDm(channel: string): boolean {
    return this.dms.has(rawId(channel));
  }

  // The text channels of every server the owner is in, the bot's reach marked (member: it can read and post there).
  channels(): Channel[] {
    if (now() - this.list.at > 300) {
      this.list.at = now();
      void guarded('discord channel list', () => this.refreshChannels());
    }
    return this.list.channels;
  }

  async forgetChannels(): Promise<void> {
    this.list.at = now();
    await guarded('discord channel list', () => this.refreshChannels());
  }

  async refreshChannels(): Promise<void> {
    const found: Channel[] = [];
    const guilds = await this.list_('/users/@me/guilds');
    for (const g of guilds) {
      const gid = str(g['id']);
      if (!(await this.ownerHere(gid))) continue;
      await this.readGuild(gid, str(g['name']));
      for (const c of await this.list_(`/guilds/${gid}/channels`)) {
        const chan = this.seeChan({ ...c, guild_id: gid });
        if (TEXT.includes(chan.type)) {
          found.push({ id: this.cid(chan.id), name: chan.name, member: this.canPost(chan) });
        }
      }
    }
    this.list = { at: now(), channels: found.sort((a, b) => a.name.localeCompare(b.name)) };
  }

  // A server's roles and the bot's own, for permissions.
  private async readGuild(gid: string, name = ''): Promise<Guild> {
    const [roles, member, info] = await Promise.all([
      this.list_(`/guilds/${gid}/roles`),
      this.get(`/guilds/${gid}/members/${this.me?.id ?? '@me'}`).catch((): Json => ({})),
      name ? Promise.resolve<Json>({ name }) : this.get(`/guilds/${gid}`).catch((): Json => ({})),
    ]);
    const g: Guild = {
      id: gid,
      name: str(info['name']) || this.guilds.get(gid)?.name || gid,
      owner: str(info['owner_id']) || this.guilds.get(gid)?.owner || '',
      roles: new Map(roles.map((r) => [str(r['id']), BigInt(str(r['permissions']) || '0')])),
      mine: Array.isArray(member['roles']) ? (member['roles'] as unknown[]).map(str) : [],
    };
    this.guilds.set(gid, g);
    return g;
  }

  // The bot's permissions in a server before any channel's overwrites.
  private basePerms(g: Guild): bigint {
    if (g.owner && g.owner === this.me?.id) return ~0n;
    let perms = g.roles.get(g.id) ?? 0n; // @everyone's role has the server's id
    for (const r of g.mine) perms |= g.roles.get(r) ?? 0n;
    return perms;
  }

  // ...and in a channel: the overwrites of @everyone, then of its roles, then of the bot itself.
  private permsIn(chan: Chan): bigint {
    const g = this.guilds.get(chan.guild);
    if (!g) return 0n;
    let perms = this.basePerms(g);
    if (perms & ADMIN) return ~0n;
    const apply = (o: Json | undefined): void => {
      if (!o) return;
      perms = (perms & ~BigInt(str(o['deny']) || '0')) | BigInt(str(o['allow']) || '0');
    };
    apply(chan.overwrites.find((o) => str(o['id']) === g.id));
    const roles = chan.overwrites.filter((o) => Number(o['type']) === 0 && g.mine.includes(str(o['id'])));
    perms =
      (perms & ~roles.reduce((m, o) => m | BigInt(str(o['deny']) || '0'), 0n)) |
      roles.reduce((m, o) => m | BigInt(str(o['allow']) || '0'), 0n);
    apply(chan.overwrites.find((o) => Number(o['type']) === 1 && str(o['id']) === this.me?.id));
    return perms;
  }

  private canPost(chan: Chan): boolean {
    const have = this.permsIn(chan);
    return (have & (VIEW | SEND)) === (VIEW | SEND);
  }

  channelName(channel: string): string {
    const chan = this.chans.get(rawId(channel));
    return !chan || chan.type === DM ? '' : chan.name;
  }

  // "<#discord:123>": the core reads the id back out of it; toDiscord writes it the way Discord does.
  channelRef(channel: string): string {
    return `<#${this.cid(rawId(channel))}>`;
  }

  via(): string {
    return '';
  }

  // Asked live: an invite or a removal must count at once.
  async botIn(channel: string): Promise<boolean> {
    const id = rawId(channel);
    if (this.dms.has(id)) return true;
    try {
      const chan = this.seeChan(await this.get(`/channels/${id}`));
      if (chan.type === DM) return true;
      await this.readGuild(chan.guild);
      return this.canPost(chan);
    } catch {
      return false;
    }
  }

  // A message link built without an API call; '' when the channel isn't known.
  link(channel: string, ts: string): string {
    const id = rawId(channel);
    if (!id || !ts) return '';
    const chan = this.chans.get(id);
    const where = this.where.get(ts) ?? id;
    if (this.dms.has(id)) return `https://discord.com/channels/@me/${where}/${ts}`;
    return chan?.guild ? `https://discord.com/channels/${chan.guild}/${where}/${ts}` : '';
  }

  permalink(channel: string, ts: string): string {
    return this.link(channel, ts);
  }

  // Discord markup -> plain text: <@id> -> @name, <#id> -> #name, custom emoji -> :name:, <url> -> url.
  readable(text: string | null | undefined): string {
    return fmt.plain(
      text,
      (id) => this.name(id),
      (id) => this.chans.get(id)?.name ?? '',
    );
  }

  // The words addressed to the bot: without the mention (or, with none, the name) that addressed it.
  ask(text: string | null | undefined): string {
    const me = this.me?.id;
    const raw = text ?? '';
    const t = me ? raw.replace(new RegExp(`^\\s*<@!?${me}>\\s*`), '') : raw;
    return this.readable(t === raw ? withoutName(t, config.callName('discord')) : t);
  }

  // --- threads ------------------------------------------------------------------------------------------------------

  // Is `thread` a Discord thread of `channel` (else a reply chain's root)? Asked once.
  private async isThread(channel: string, thread: string): Promise<boolean> {
    const key = `${channel} ${thread}`;
    const known = this.real.get(key);
    if (known !== undefined) return known;
    let real = false;
    try {
      const chan = this.seeChan(await this.get(`/channels/${thread}`));
      real = THREADS.includes(chan.type) && chan.parent === channel;
    } catch {
      real = false;
    }
    this.real.set(key, real);
    return real;
  }

  // The thread for the message `ts`: a Discord thread started from it in a server channel (its id is the message's),
  // the reply chain it roots in a DM or where threads can't be made.
  async threadFor(channel: string, ts: string, title: string): Promise<string> {
    const ch = rawId(channel);
    const inside = this.where.get(ts); // already inside a thread
    if (inside) return inside;
    if (this.dms.has(ch)) return ts;
    if (await this.isThread(ch, ts)) return ts;
    const name = head(
      shortcodes(title || '')
        .replace(/\s+/g, ' ')
        .trim() || 'Chat',
      100,
    );
    try {
      await this.call('POST', `/channels/${ch}/messages/${ts}/threads`, {
        body: { name, auto_archive_duration: 1440 },
      });
      this.real.set(`${ch} ${ts}`, true);
    } catch (error) {
      if (error instanceof DiscordError && error.code === 160004)
        this.real.set(`${ch} ${ts}`, true); // it has one
      else {
        log.warn('discord: could not start a thread, using a reply chain instead:', this.scrub(error));
        this.real.set(`${ch} ${ts}`, false);
      }
    }
    return ts;
  }

  async startThread(
    channel: string,
    title: string,
    text: string,
    opts: Omit<PostOptions, 'broadcast' | 'noteBelow' | 'previews'> = {},
  ): Promise<[string | null, string | null]> {
    const ts = await this.post(channel, null, text, opts);
    if (ts === null) return [null, null];
    const thread = await this.threadFor(channel, ts, title);
    return [thread, ts];
  }

  // Where a send goes: into the thread's channel, or into the channel as a reply to the chain's root.
  private async target(channel: string, thread: string | null): Promise<{ id: string; reply: string }> {
    const ch = rawId(channel);
    if (!thread) return { id: ch, reply: '' };
    if (await this.isThread(ch, thread)) return { id: thread, reply: '' };
    return { id: ch, reply: thread };
  }

  // --- sending ------------------------------------------------------------------------------------------------------

  private allowed(content: string): Json {
    return { parse: [], users: fmt.tagged(content) };
  }

  // The message body: `md` (else `text`, unless a note stands alone) and the note as its small grey line.
  private body(text: string, md: string | null | undefined, note: string | null | undefined): string {
    const main = md || note ? (md ?? '') : text;
    return [fmt.toDiscord(main), fmt.note(note)].filter(Boolean).join('\n');
  }

  private async send(
    channel: string,
    thread: string | null,
    text: string,
    opts: {
      md?: string | null | undefined;
      note?: string | null | undefined;
      buttons?: readonly Button[] | null | undefined;
      previews?: boolean;
    },
  ): Promise<string[]> {
    const content = this.body(text, opts.md, opts.note);
    const components = this.components(opts.buttons);
    if (!content && !components.length) return [];
    this.failedWhy = '';
    const ids: string[] = [];
    try {
      const to = await this.target(channel, thread);
      const pieces = content ? fmt.chunks(content) : [''];
      for (const [i, piece] of pieces.entries()) {
        const body: Json = {
          content: piece,
          allowed_mentions: this.allowed(piece),
          flags: opts.previews ? 0 : 4, // SUPPRESS_EMBEDS
          ...(i === pieces.length - 1 && components.length ? { components } : {}),
          ...(to.reply && i === 0 ? { message_reference: { message_id: to.reply, fail_if_not_exists: false } } : {}),
        };
        const r = rec(await this.sendOnce(to.id, body));
        const id = str(r['id']);
        ids.push(id);
        this.sentTo(rawId(channel), to, id);
      }
    } catch (error) {
      log.warn('discord send failed:', this.scrub(error));
      this.failedWhy = this.scrub(error);
    }
    return ids;
  }

  // POST a message, once more when Discord says to try again (a 5xx).
  private async sendOnce(channelId: string, body: Json, files?: Call['files']): Promise<unknown> {
    let last: unknown;
    for (let i = 0; i < SEND_TRIES; i++) {
      try {
        return await this.call('POST', `/channels/${channelId}/messages`, { body, ...(files ? { files } : {}) });
      } catch (error) {
        last = error;
        if (!(error instanceof DiscordError) || error.status < 500) throw error;
        await Bun.sleep(200 * (i + 1));
      }
    }
    throw last;
  }

  private sentTo(channel: string, to: { id: string; reply: string }, id: string): void {
    if (to.id !== channel) this.inThread(id, to.id);
    if (to.reply) {
      this.roots.set(`${channel} ${id}`, to.reply);
      cap(this.roots, this.limits.rootsMax);
    }
    this.flush();
  }

  lastError(): string {
    return this.failedWhy;
  }

  // The ts of the message (of the last one holding the buttons, if a long text was split), or null. broadcast and
  // noteBelow mean nothing here.
  async post(channel: string, thread: string | null, text: string, opts: PostOptions = {}): Promise<string | null> {
    const ids = await this.send(channel, thread, text, opts);
    if (!ids.length) return null;
    const ts = (opts.buttons?.length ? ids.at(-1) : ids[0]) ?? null;
    this.changed(channel, thread || ts);
    return ts;
  }

  async update(
    channel: string,
    ts: string,
    text: string,
    opts: Omit<PostOptions, 'broadcast' | 'noteBelow' | 'previews'> = {},
  ): Promise<boolean> {
    this.failedWhy = '';
    const content = fmt.truncate(this.body(text, opts.md, opts.note), 1900);
    try {
      await this.call('PATCH', `/channels/${this.where.get(ts) ?? rawId(channel)}/messages/${ts}`, {
        body: {
          content,
          allowed_mentions: this.allowed(content),
          components: this.components(opts.buttons),
        },
      });
    } catch (error) {
      log.warn('discord edit failed:', this.scrub(error));
      this.failedWhy = this.scrub(error);
      return false;
    }
    this.changed(channel, ts);
    return true;
  }

  async endLine(channel: string, ts: string, text: string, note: string): Promise<void> {
    await this.update(channel, ts, text, { note });
  }

  async noteOnly(channel: string, thread: string | null, line: string): Promise<string | null> {
    return this.post(channel, thread, line.replace(/:[a-z0-9_+-]+:\s*/g, ''), { note: line });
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

  // Slack's reaction names -> the emoji; a name that has none is skipped (a reaction is a courtesy).
  async react(channel: string, ts: string, name: string, remove = false): Promise<void> {
    const sign = EMOJI[String(name).replace(/^:+|:+$/g, '')];
    if (!sign) return;
    const route = `/channels/${this.where.get(ts) ?? rawId(channel)}/messages/${ts}/reactions/${encodeURIComponent(sign)}/@me`;
    try {
      await this.call(remove ? 'DELETE' : 'PUT', route);
    } catch {
      // already there, already gone, or not allowed
    }
  }

  // Delete one of the bot's own messages; one already gone counts as deleted.
  async delete(channel: string, ts: string): Promise<boolean> {
    try {
      await this.call('DELETE', `/channels/${this.where.get(ts) ?? rawId(channel)}/messages/${ts}`);
      return true;
    } catch (error) {
      if (error instanceof DiscordError && error.code === 10008) return true;
      log.warn('not deleted:', channel, ts, this.scrub(error).slice(0, 120));
      return false;
    }
  }

  // Send the files (10 to a message, within what a server takes) with the comment as the first message's text (on its
  // own before them when too long). The ts of the message carrying the comment (the first); throws when Discord took
  // nothing.
  async upload(
    channel: string,
    thread: string | null,
    paths: string[],
    comment: string | null = null,
  ): Promise<string | null> {
    const batches: { name: string; data: Uint8Array }[][] = [];
    let cur: { name: string; data: Uint8Array }[] = [];
    let size = 0;
    const taken = new Set<string>();
    for (const p of paths) {
      try {
        const n = statSync(p).size;
        if (n > MAX_UPLOAD) {
          log.warn(`discord: file too big to send (${MAX_UPLOAD / 1024 / 1024} MiB limit):`, basename(p));
          continue;
        }
        if (cur.length >= FILES_PER_MESSAGE || (cur.length && size + n > MAX_UPLOAD)) {
          batches.push(cur);
          cur = [];
          size = 0;
        }
        cur.push({ name: freeName(basename(p), taken), data: new Uint8Array(readFileSync(p)) });
        size += n;
      } catch (error) {
        log.warn('discord: file unreadable:', basename(p), String(error));
      }
    }
    if (cur.length) batches.push(cur);
    const text = fmt.toDiscord(comment);
    const fits = text !== '' && text.length <= fmt.LIMIT;
    let first: string | null = null;
    if (comment && (!fits || !batches.length)) first = await this.post(channel, thread, comment, { md: comment });
    const to = await this.target(channel, thread);
    for (const [i, files] of batches.entries()) {
      const caption = i === 0 && first === null && fits ? text : '';
      const r = rec(
        await this.sendOnce(
          to.id,
          {
            content: caption,
            allowed_mentions: this.allowed(caption),
            flags: 4,
            ...(to.reply && i === 0 ? { message_reference: { message_id: to.reply, fail_if_not_exists: false } } : {}),
          },
          files,
        ),
      );
      this.sentTo(rawId(channel), to, str(r['id']));
      first ??= str(r['id']) || null;
    }
    if (first === null && (batches.length || comment))
      throw new Error("Discord didn't accept the files or the message");
    if (first !== null) this.changed(channel, thread || first);
    return first;
  }

  // Replace the text of a message carrying files (its attachments stay). Throws when Discord refuses.
  async updateCaption(channel: string, ts: string, md: string): Promise<void> {
    const content = fmt.truncate(fmt.toDiscord(md), 1900);
    await this.call('PATCH', `/channels/${this.where.get(ts) ?? rawId(channel)}/messages/${ts}`, {
      body: { content, allowed_mentions: this.allowed(content) },
    });
    this.changed(channel, ts);
  }

  // The newest message with files the bot sent in this channel after `since` (a message id, or an epoch time).
  async findUpload(channel: string, since: string | number): Promise<string | null> {
    const s = String(since);
    const after = /^\d+$/.test(s) && s.length >= 15 ? s : /^\d+(\.\d+)?$/.test(s) ? snowflake(Number(s)) : '0';
    const found = (await this.list_(`/channels/${rawId(channel)}/messages`, { limit: '50', after: after || '0' }))
      .filter((m) => this.isMine(rec(m['author'])) && arr(m['attachments']).length)
      .map((m) => str(m['id']))
      .sort(cmp);
    return found.at(-1) ?? null;
  }

  // --- files --------------------------------------------------------------------------------------------------------

  // The bytes of an attachment's URL (Discord's CDN only).
  async fetchBytes(url: string): Promise<Uint8Array> {
    if (!CDN.includes(new URL(url).hostname)) throw new Error('not a Discord attachment link');
    const res = await this.http(url, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`HTTP Error ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  // [path here, ''] of one attachment saved under FILES/<folder>, else ['', why not].
  async fetch(file: Json, folder: string): Promise<[string, string]> {
    return this.save(file, folder, new Set());
  }

  private async save(file: Json, folder: string, used: Set<string>): Promise<[string, string]> {
    const url = str(file['discord_attachment']);
    if (!url) return ['', 'Discord gave no link to it'];
    const aid = str(file['id']) || url;
    let fname = (str(file['name']) || aid.slice(-12)).replace(/[^\p{L}\p{N}_.-]+/gu, '_').slice(0, 80);
    const dest = join(this.files, folder);
    let path: string;
    try {
      if (Number(file['size'] || 0) > MAX_DOWNLOAD) {
        log.warn(`discord: attachment too big to download (${MAX_DOWNLOAD / 1024 / 1024} MiB limit):`, fname);
        return ['', `it is over the ${MAX_DOWNLOAD / 1024 / 1024} MB limit`];
      }
      const data = await this.fetchBytes(url);
      mkdirSync(dest, { recursive: true });
      // the same file again keeps its name; another of that name gets a suffix
      const taken = new Set([...used, ...readdirSync(dest).filter((n) => this.saved.get(join(dest, n)) !== aid)]);
      fname = freeName(fname, taken);
      used.add(fname);
      path = join(dest, fname);
      this.saved.set(path, aid);
      writeFileSync(path, data);
      chmodSync(path, 0o644);
    } catch (error) {
      log.warn('discord: file download failed:', fname, this.scrub(error).slice(0, 80));
      return ['', `couldn't download it: ${this.scrub(error).slice(0, 100)}`];
    }
    return [path, ''];
  }

  // Save a message's files under FILES/<folder>; the paths as the agent sees them.
  async download(files: readonly Json[], folder: string): Promise<string[]> {
    const used = new Set<string>();
    const out: string[] = [];
    for (const f of files) {
      const [p] = await this.save(f, folder, used);
      if (p) out.push(`${AGENT_FILES}/${folder}/${basename(p)}`);
    }
    return out;
  }

  // --- history ------------------------------------------------------------------------------------------------------

  // A Discord message -> the chat ThreadMessage, `native` the message itself.
  threadMessage(m: Json): ThreadMessage {
    const author = rec(m['author']);
    const raw = str(m['content']);
    const me = this.isMine(author);
    const bot = Boolean(author['bot']) || me;
    const uid = str(author['id']);
    this.see(author, rec(m['member']), '');
    return {
      ts: str(m['id']),
      user: bot && !me ? '' : this.cid(uid),
      name: me ? NAME : this.people.get(uid)?.name || str(author['global_name']) || str(author['username']) || 'An app',
      text: me ? raw.trim() : this.ask(raw).trim(),
      raw_text: raw,
      files: this.filesOf(m),
      bot,
      me,
      mentioned: this.tags(raw, m),
      edited: Boolean(m['edited_timestamp']),
      deleted: false, // a deleted message is not returned at all
      notice: ![0, 19].includes(Number(m['type'] ?? 0)),
      at: seconds(str(m['id'])),
      native: m,
    };
  }

  private sorted(msgs: Json[]): ThreadMessage[] {
    const seen = new Set<string>();
    return [...msgs]
      .sort((a, b) => cmp(str(a['id']), str(b['id'])))
      .filter((m) => str(m['id']) && Number(m['type'] ?? 0) !== 21 && !seen.has(str(m['id'])) && seen.add(str(m['id'])))
      .map((m) => this.threadMessage(m));
  }

  // Up to `max` messages of a channel, newest first, from before `before` (a snowflake) when given.
  private async page(channel: string, max: number, before = ''): Promise<Json[]> {
    const out: Json[] = [];
    let at = before;
    while (out.length < max) {
      const got = await this.list_(`/channels/${channel}/messages`, {
        limit: String(Math.min(100, max - out.length)),
        ...(at ? { before: at } : {}),
      });
      out.push(...got);
      if (got.length < 100) break;
      at = got.map((m) => str(m['id'])).sort(cmp)[0] ?? '';
    }
    return out;
  }

  // Every message of the thread, its root first; null when the bot can't read it.
  async replies(channel: string, thread: string): Promise<ThreadMessage[] | null> {
    const ch = rawId(channel);
    try {
      if (await this.isThread(ch, thread)) {
        const root = await this.get(`/channels/${ch}/messages/${thread}`).catch(() => null);
        const inside = await this.page(thread, 1000);
        return this.sorted([...(root ? [root] : []), ...inside]);
      }
      // a reply chain: the channel's recent messages that lead back to the root
      const recent = await this.page(ch, 300);
      const byId = new Map(recent.map((m) => [str(m['id']), m]));
      const rootOf = (m: Json): string => {
        let at = m;
        for (let i = 0; i < 20; i++) {
          const up = str(rec(at['message_reference'])['message_id']);
          const next = up ? byId.get(up) : undefined;
          if (!up) return str(at['id']);
          if (!next) return up;
          at = next;
        }
        return str(at['id']);
      };
      const chain = recent.filter((m) => str(m['id']) === thread || rootOf(m) === thread);
      if (!chain.some((m) => str(m['id']) === thread)) {
        const root = await this.get(`/channels/${ch}/messages/${thread}`).catch(() => null);
        if (root) chain.push(root);
      }
      return chain.length ? this.sorted(chain) : null;
    } catch (error) {
      log.warn('thread unreadable:', channel, thread, this.scrub(error).slice(0, 120));
      return null;
    }
  }

  keep(): void {
    // Discord keeps every message itself
  }

  async renameThread(): Promise<void> {
    // a reply chain has no name
  }

  // When the message was sent: read off its snowflake.
  sentAt(msg: ThreadMessage): number {
    return msg.at ?? seconds(msg.ts);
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
        const msgs = (await this.replies(channel, thread)) ?? [];
        return since ? msgs.filter((m) => cmp(m.ts, since) >= 0) : msgs;
      }
      const ch = rawId(channel);
      const dm = this.dms.has(ch);
      const oldest = seconds(triggerTs) - (dm ? RECENT_DM : RECENT);
      const got = await this.list_(`/channels/${ch}/messages`, {
        limit: String(dm ? DM_LINES : 12),
        before: String(BigInt(triggerTs) + 1n), // the trigger included
      });
      return this.sorted(got.filter((m) => seconds(str(m['id'])) >= oldest));
    } catch (error) {
      log.warn('context failed:', this.scrub(error).slice(0, 120));
      return [];
    }
  }

  // Messages -> ['[Oct 28 12:30 PM] Name: text' lines, downloaded file paths], skipping the bot's own.
  async transcript(msgs: readonly ThreadMessage[], folder: string | null = null): Promise<[string[], string[]]> {
    const lines: string[] = [];
    const files: string[] = [];
    for (const m of msgs) {
      if (m.me) continue;
      let who = m.name || this.name(m.user || '?');
      if (m.bot) who += ' (app)';
      lines.push(`[${say(this.sentAt(m) || now(), 'stamp')}] ${who}: ${this.readable(m.raw_text.trim())}`);
      const got = folder && m.files.length ? await this.download(m.files, folder) : [];
      if (got.length) lines.push(`    attached: ${got.map((g) => basename(g)).join(', ')}`);
      files.push(...got);
    }
    return [lines, files];
  }
}
