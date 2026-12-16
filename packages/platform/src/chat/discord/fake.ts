// A fake Discord: stands in for DiscordTransport's Link (discord.js's gateway and REST client), keeps channels, threads
// and messages like Discord, records every REST call, answers with Discord's own JSON and error codes, and builds the
// gateway packets Discord sends (people write through human(), which stores the message and returns its packet).
import { DiscordError, type Call, type Link, type Packet } from './link.ts';
import { DiscordTransport, type Store } from './transport.ts';
import type { MakeFakeChannel } from '../testing.ts';
import type { Json } from '../contract.ts';

export const BOT_ID = '1200000000000000099';
export const OWNER_ID = '1100000000000000001';
export const GUILD_ID = '1300000000000000001';
export const GENERAL = '1400000000000000001'; // a text channel of the server
export const OTHER = '1400000000000000002'; // another text channel
export const EPOCH = 1420070400000n;

// A JSON value as text ('' for anything but text and numbers).
export function txt(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : fallback;
}

export interface Person {
  id: string;
  username: string;
  global_name: string | null;
  bot?: boolean;
  avatar?: string | null;
}

export function user(id: string = OWNER_ID, name = 'Sam', bot = false): Person {
  return {
    id,
    username: name.toLowerCase(),
    global_name: name,
    ...(bot ? { bot: true } : {}),
    avatar: 'hash' + id.slice(-2),
  };
}

export const OWNER = user(OWNER_ID, 'Sam');
export const STRANGER = user('1100000000000000002', 'Mallory');
export const FRIEND = user('1100000000000000003', 'Alex');

export interface Channel {
  id: string;
  type: number;
  guild_id?: string;
  name?: string;
  parent_id?: string;
  recipient?: string;
  permission_overwrites?: Json[];
}

export type Rec = [method: string, route: string, body: Json | undefined, files: Call['files'] | undefined];

// Every permission bit the bot needs, as a server's @everyone role grants them.
export const PERMS = String(
  (1n << 10n) | (1n << 11n) | (1n << 38n) | (1n << 35n) | (1n << 16n) | (1n << 15n) | (1n << 6n),
);

export class FakeDiscord implements Link {
  calls: Rec[] = [];
  channels = new Map<string, Channel>();
  messages = new Map<string, Json[]>(); // channel -> its messages, oldest first
  members = new Set<string>([OWNER_ID, BOT_ID]); // of the server
  roles: Json[] = [{ id: GUILD_ID, permissions: PERMS }];
  flags = 1 << 18; // the application's flags: Message Content intent on
  failures: [method: string, route: RegExp, error: Error | null][] = [];
  files = new Map<string, Uint8Array>(); // attachment url -> its bytes
  packets: ((p: Packet) => void)[] = [];
  states: ((up: boolean, why: string) => void)[] = [];
  loggedIn = false;
  loginError = '';
  private clock = 1_800_000_000_000n; // ms since the Unix epoch; one second per message
  private seq = 0n;
  private dms = new Map<string, string>(); // user -> their DM channel
  private nextChannel = 1500000000000000001n;
  private nextInteraction = 1600000000000000001n;

  constructor() {
    this.reset();
  }

  reset(): void {
    this.calls = [];
    this.channels = new Map([
      [GENERAL, { id: GENERAL, type: 0, guild_id: GUILD_ID, name: 'general', permission_overwrites: [] }],
      [OTHER, { id: OTHER, type: 0, guild_id: GUILD_ID, name: 'random', permission_overwrites: [] }],
    ]);
    this.messages = new Map();
    this.members = new Set([OWNER_ID, BOT_ID]);
    this.roles = [{ id: GUILD_ID, permissions: PERMS }];
    this.flags = 1 << 18;
    this.failures = [];
    this.files = new Map();
    this.loggedIn = false;
    this.loginError = '';
    this.dms = new Map();
    this.nextChannel = 1500000000000000001n;
  }

  // --- the Link ---------------------------------------------------------------------------------------------------

  onPacket(fn: (p: Packet) => void): void {
    this.packets.push(fn);
  }

  onState(fn: (up: boolean, why: string) => void): void {
    this.states.push(fn);
  }

  login(): Promise<void> {
    if (this.loginError) return Promise.reject(new Error(this.loginError));
    this.loggedIn = true;
    for (const fn of this.states) fn(true, '');
    return Promise.resolve();
  }

  destroy(): Promise<void> {
    this.loggedIn = false;
    return Promise.resolve();
  }

  call(c: Call): Promise<unknown> {
    this.calls.push([c.method, c.route, c.body, c.files]);
    const i = this.failures.findIndex(([m, r]) => m === c.method && r.test(c.route));
    if (i >= 0) {
      const [, , error] = this.failures.splice(i, 1)[0] ?? [];
      if (error) return Promise.reject(error);
    }
    try {
      return Promise.resolve(this.answer(c));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error('the fake failed'));
    }
  }

  // The next call of this method whose route matches fails with the error.
  fail(method: Call['method'], route: RegExp, error: Error): void {
    this.failures.push([method, route, error]);
  }

  // --- what was sent ----------------------------------------------------------------------------------------------

  of(method: string, route?: RegExp): Rec[] {
    return this.calls.filter(([m, r]) => m === method && (!route || route.test(r)));
  }

  // The messages the bot posted: [channel id, body, files].
  posted(channel?: string): [string, Json, Call['files'] | undefined][] {
    return this.calls
      .filter(([m, r]) => m === 'POST' && /^\/channels\/\d+\/messages$/.test(r))
      .map(([, r, b, f]): [string, Json, Call['files'] | undefined] => [r.split('/')[2] ?? '', b ?? {}, f])
      .filter(([c]) => channel === undefined || c === channel);
  }

  // The stored messages of a channel (oldest first).
  in(channel: string): Json[] {
    return this.messages.get(channel) ?? [];
  }

  // --- the world --------------------------------------------------------------------------------------------------

  id(): string {
    this.clock += 1000n;
    this.seq = (this.seq + 1n) % 4096n;
    return String(((this.clock - EPOCH) << 22n) | this.seq);
  }

  // A message's time in ms since the Unix epoch.
  at(id: string): number {
    return Number((BigInt(id) >> 22n) + EPOCH);
  }

  dm(uid: string): string {
    let id = this.dms.get(uid);
    if (!id) {
      id = String(this.nextChannel++);
      this.dms.set(uid, id);
      this.channels.set(id, { id, type: 1, recipient: uid });
    }
    return id;
  }

  // A channel of the server the bot has no permission in.
  lock(channel: string): void {
    const c = this.channels.get(channel);
    if (c) c.permission_overwrites = [{ id: GUILD_ID, type: 0, allow: '0', deny: String((1n << 11n) | (1n << 10n)) }];
  }

  // A thread of a text channel, started from a message (its id is the message's).
  thread(parent: string, from: string, name = 'thread'): string {
    this.channels.set(from, { id: from, type: 11, guild_id: GUILD_ID, name, parent_id: parent });
    return from;
  }

  private store(channel: string, m: Json): Json {
    const list = this.messages.get(channel) ?? [];
    list.push(m);
    this.messages.set(channel, list);
    return m;
  }

  private find(channel: string, id: string): Json | undefined {
    return this.in(channel).find((m) => m['id'] === id);
  }

  private mentions(content: string, replied: Json | undefined): Json[] {
    const ids = new Set([...content.matchAll(/<@!?(\d+)>/g)].map((m) => m[1] ?? ''));
    const author = replied ? (replied['author'] as Json | undefined) : undefined;
    if (author?.['id']) ids.add(txt(author['id']));
    return [...ids].filter(Boolean).map((id) => ({ id }));
  }

  private make(channel: string, author: Json, content: string, extra: Json = {}): Json {
    const chan = this.channels.get(channel);
    const ref = (extra['message_reference'] as Json | undefined)?.['message_id'];
    const replied = ref ? this.find(channel, txt(ref)) : undefined;
    return {
      id: this.id(),
      channel_id: channel,
      ...(chan?.guild_id ? { guild_id: chan.guild_id } : {}),
      author,
      content,
      attachments: [],
      embeds: [],
      type: ref ? 19 : 0,
      timestamp: '2026-12-03T00:00:00.000000+00:00',
      edited_timestamp: null,
      ...(replied ? { referenced_message: replied } : {}),
      ...extra,
      mentions: this.mentions(content, replied),
    };
  }

  // A person writes: the message is stored and its gateway packet returned (nothing is delivered yet).
  human(
    channel: string,
    text: string,
    opts: { by?: Person; reply?: string; files?: { name: string; data: string; size?: number }[]; type?: number } = {},
  ): Packet {
    const attachments = (opts.files ?? []).map((f, i) => {
      const url = `https://cdn.discordapp.com/attachments/${channel}/${i + 1}/${encodeURIComponent(f.name)}`;
      this.files.set(url, new TextEncoder().encode(f.data));
      return {
        id: String(1700000000000000000n + BigInt(this.files.size)),
        filename: f.name,
        size: f.size ?? f.data.length,
        url,
        content_type: 'application/octet-stream',
      };
    });
    const m = this.make(channel, { ...(opts.by ?? OWNER) }, text, {
      attachments,
      ...(opts.reply ? { message_reference: { message_id: opts.reply, channel_id: channel } } : {}),
      ...(opts.type !== undefined ? { type: opts.type } : {}),
    });
    this.store(channel, m);
    return { t: 'MESSAGE_CREATE', d: m };
  }

  // The packet of an edit of a stored message.
  edit(channel: string, id: string, text: string): Packet {
    const m = this.find(channel, id);
    if (!m) throw new Error(`no message ${id}`);
    m['content'] = text;
    m['edited_timestamp'] = '2026-12-03T00:01:00.000000+00:00';
    m['mentions'] = this.mentions(text, undefined);
    return { t: 'MESSAGE_UPDATE', d: m };
  }

  // Delete a stored message; the packet that says so.
  remove(channel: string, id: string): Packet {
    this.messages.set(
      channel,
      this.in(channel).filter((m) => m['id'] !== id),
    );
    return {
      t: 'MESSAGE_DELETE',
      d: { id, channel_id: channel, ...(this.channels.get(channel)?.guild_id ? { guild_id: GUILD_ID } : {}) },
    };
  }

  // A button press on a stored message.
  press(customId: string, channel: string, message: string, by: Person = OWNER): Packet {
    const m = this.find(channel, message);
    const chan = this.channels.get(channel);
    const who = { id: by.id, username: by.username, global_name: by.global_name };
    return {
      t: 'INTERACTION_CREATE',
      d: {
        id: String(this.nextInteraction++),
        token: 'tok',
        type: 3,
        channel_id: channel,
        ...(chan?.guild_id ? { guild_id: chan.guild_id, member: { user: who } } : { user: who }),
        data: { custom_id: customId, component_type: 2 },
        message: m ?? { id: message, channel_id: channel },
      },
    };
  }

  // The custom ids of the buttons on a stored message.
  buttons(channel: string, id: string): string[] {
    const rows = (this.find(channel, id)?.['components'] as Json[] | undefined) ?? [];
    return rows.flatMap((r) => (r['components'] as Json[]).map((b) => String(b['custom_id'])));
  }

  // --- REST -------------------------------------------------------------------------------------------------------

  private err(status: number, code: number, message: string): DiscordError {
    return new DiscordError(message, status, code);
  }

  private channel(id: string): Channel {
    const c = this.channels.get(id);
    if (!c) throw this.err(404, 10003, 'Unknown Channel');
    return c;
  }

  // The bot may write in this channel (not locked by an overwrite).
  private writable(c: Channel): void {
    const deny = (c.permission_overwrites ?? []).reduce((m, o) => m | BigInt(txt(o['deny'], '0')), 0n);
    if (deny & (1n << 11n)) throw this.err(403, 50013, 'Missing Permissions');
  }

  private answer(c: Call): unknown {
    const route = c.route;
    const body = c.body ?? {};
    let m: RegExpExecArray | null;
    if (route === '/users/@me') {
      return { id: BOT_ID, username: 'companion_bot', global_name: 'Companion', bot: true };
    }
    if (route === '/applications/@me') return { id: BOT_ID, flags: this.flags };
    if (route === '/users/@me/channels') {
      const uid = String(body['recipient_id']);
      if (uid === STRANGER.id + '9') throw this.err(403, 50007, 'Cannot send messages to this user');
      return this.channel(this.dm(uid));
    }
    if ((m = /^\/users\/(\d+)$/.exec(route))) {
      const who = [OWNER, STRANGER, FRIEND].find((p) => p.id === m?.[1]);
      if (!who) throw this.err(404, 10013, 'Unknown User');
      return who;
    }
    if (route === '/users/@me/guilds') return [{ id: GUILD_ID, name: 'Team' }];
    if ((m = /^\/guilds\/(\d+)$/.exec(route))) return { id: m[1], name: 'Team', owner_id: '1100000000000000777' };
    if ((m = /^\/guilds\/(\d+)\/channels$/.exec(route))) {
      return [...this.channels.values()].filter((x) => x.guild_id === m?.[1] && x.type === 0);
    }
    if ((m = /^\/guilds\/(\d+)\/roles$/.exec(route))) return this.roles;
    if ((m = /^\/guilds\/(\d+)\/members\/(\d+)$/.exec(route))) {
      if (!this.members.has(m[2] ?? '')) throw this.err(404, 10007, 'Unknown Member');
      return { user: { id: m[2] }, roles: [] };
    }
    if ((m = /^\/channels\/(\d+)$/.exec(route))) return this.channel(m[1] ?? '');
    if ((m = /^\/channels\/(\d+)\/messages$/.exec(route)))
      return c.method === 'GET' ? this.list(m[1] ?? '', c) : this.send(m[1] ?? '', c);
    if ((m = /^\/channels\/(\d+)\/messages\/(\d+)$/.exec(route))) return this.one(m[1] ?? '', m[2] ?? '', c);
    if ((m = /^\/channels\/(\d+)\/messages\/(\d+)\/threads$/.exec(route)))
      return this.start(m[1] ?? '', m[2] ?? '', body);
    if ((m = /^\/channels\/(\d+)\/messages\/(\d+)\/reactions\/([^/]+)\/@me$/.exec(route))) {
      this.find(m[1] ?? '', m[2] ?? '');
      return null;
    }
    if (/^\/interactions\/\d+\/[^/]+\/callback$/.test(route)) return null;
    throw this.err(404, 0, `the fake has no ${c.method} ${route}`);
  }

  private list(channel: string, c: Call): Json[] {
    this.channel(channel);
    const q = c.query ?? {};
    let all = [...this.in(channel)];
    if (q['before']) all = all.filter((x) => BigInt(String(x['id'])) < BigInt(q['before'] ?? '0'));
    if (q['after']) all = all.filter((x) => BigInt(String(x['id'])) > BigInt(q['after'] ?? '0'));
    all.sort((a, b) => (BigInt(String(b['id'])) < BigInt(String(a['id'])) ? -1 : 1)); // newest first
    return all.slice(0, Number(q['limit'] ?? 50));
  }

  private send(channel: string, c: Call): Json {
    const body = c.body ?? {};
    const chan = this.channel(channel);
    this.writable(chan);
    const content = txt(body['content']);
    if (content.length > 2000)
      throw this.err(400, 50035, 'Invalid Form Body: content: Must be 2000 or fewer in length.');
    const attachments = (c.files ?? []).map((f, i) => ({
      id: String(1800000000000000000n + BigInt(i)),
      filename: f.name,
      size: f.data.length,
    }));
    const ref = body['message_reference'];
    const msg = this.make(
      channel,
      { id: BOT_ID, username: 'companion_bot', global_name: 'Companion', bot: true },
      content,
      {
        attachments,
        ...(body['components'] ? { components: body['components'] } : {}),
        ...(ref ? { message_reference: { message_id: (ref as Json)['message_id'], channel_id: channel } } : {}),
        flags: body['flags'] ?? 0,
      },
    );
    return this.store(channel, msg);
  }

  private one(channel: string, id: string, c: Call): unknown {
    this.channel(channel);
    const msg = this.find(channel, id);
    if (!msg) throw this.err(404, 10008, 'Unknown Message');
    if (c.method === 'GET') return msg;
    if (c.method === 'DELETE') {
      this.messages.set(
        channel,
        this.in(channel).filter((x) => x['id'] !== id),
      );
      return null;
    }
    if ((msg['author'] as Json)['id'] !== BOT_ID)
      throw this.err(403, 50005, 'Cannot edit a message authored by another user');
    const body = c.body ?? {};
    if (txt(body['content']).length > 2000)
      throw this.err(400, 50035, 'Invalid Form Body: content: Must be 2000 or fewer in length.');
    if ('content' in body) msg['content'] = body['content'];
    if ('components' in body) msg['components'] = body['components'];
    msg['edited_timestamp'] = '2026-12-03T00:02:00.000000+00:00';
    return msg;
  }

  private start(channel: string, from: string, body: Json): Json {
    this.channel(channel);
    if (!this.find(channel, from)) throw this.err(404, 10008, 'Unknown Message');
    if (this.channels.has(from)) throw this.err(400, 160004, 'A thread has already been created for this message');
    const parent = this.channels.get(channel);
    if (parent?.permission_overwrites?.some((o) => BigInt(txt(o['deny'], '0')) & (1n << 35n)))
      throw this.err(403, 50013, 'Missing Permissions');
    this.thread(channel, from, txt(body['name']));
    this.store(
      from,
      this.make(from, { id: BOT_ID, username: 'companion_bot', bot: true }, '', {
        type: 21,
        message_reference: { message_id: from, channel_id: channel },
      }),
    );
    return { ...this.channel(from) };
  }

  // The bytes of an attachment's CDN link.
  fetchBytes = async (url: string): Promise<Uint8Array> => {
    const data = this.files.get(url);
    if (!data) throw new Error(`HTTP Error 404: ${url}`);
    return Promise.resolve(data);
  };
}

// companion.db's store, in memory.
export class FakeStore implements Store {
  rows: Record<string, unknown> = {};
  events: [string, string, Json][] = [];

  event(kind: string, title: string, more: Json = {}): void {
    this.events.push([kind, title, more]);
  }

  storeAll(): Record<string, unknown> {
    return JSON.parse(JSON.stringify(this.rows)) as Record<string, unknown>;
  }

  storePut(items: Readonly<Record<string, unknown>>): void {
    Object.assign(this.rows, JSON.parse(JSON.stringify(items)));
  }

  storeDelete(keys: readonly string[]): void {
    for (const k of keys) delete this.rows[k];
  }
}

export function apiError(status: number, code: number, message: string): DiscordError {
  return new DiscordError(message, status, code);
}

// The contract suite's Discord: gateway and REST faked, the owner's DM with the bot.
export const fakeChannel: MakeFakeChannel = async (ctx) => {
  const api = new FakeDiscord();
  const transport = new DiscordTransport(ctx, { link: api, token: 'TEST-TOKEN' });
  await transport.connect();
  const dm = api.dm(OWNER_ID);
  return {
    transport,
    ownerChat: `discord:${dm}`,
    ownerWrites: (text) => transport.handlePacket(api.human(dm, text)),
    sent: () => api.posted().map(([, body]) => txt(body['content'])),
  };
};
