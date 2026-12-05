// The Telegram transport: the raw Bot API over HTTPS, long polling, rich messages.
// Threads: in the bot's private chat a thread is a topic (createForumTopic; only where Telegram said topics are on for
// the bot, getMe.has_topics_enabled, or a message came with a message_thread_id); everywhere else it is the root message
// of a reply chain (in a forum supergroup, the topic id). The bot is in two kinds of chats: private ones (a chat id is
// the person's user id) and groups, which count only when the owner added the bot (anyone can add a bot to a group).
// History: Telegram has no history API, so every message seen or sent is kept in a bounded, persisted log per
// (chat, thread), with the edits Telegram reports (it never reports deletions); people and groups are remembered the
// same way. replies() and threadMessages() read that log. Persisted rows live in the companion store under `tg:`, in
// the Python companion's exact shapes (an upgrade carries the offset, logs and button values over as they are).
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { Channel } from '@agentlab/companion-store';
import { z } from 'zod';
import * as config from '../config.ts';
import { AGENT_FILES, DM_LINES, FILES, NAME, RECENT, RECENT_DM, TOKEN_FILES, log, ownerIn, secret } from '../config.ts';
import { GUEST, type GuestState } from '../fsm.ts';
import { guarded, later } from '../later.ts';
import type { Action, Button, Json, Message, ThreadMessage } from '../shapes.ts';
import { callsName, cap, emoji, freeName, split, withoutName } from '../text.ts';
import { say } from '../when.ts';
import * as fmt from './telegram-format.ts';
import type { Matcher, OnAction, OnChange, OnMessage, Person, PostOptions, Problem, Transport } from './transport.ts';

export const API = 'https://api.telegram.org';
export const RICH_LIMIT = 30000; // the API allows 32768 characters per rich message
export const RICH_MAX = 32000; // ...counted after escaping
export const HTML_LIMIT = 3900; // 4096 per sendMessage
export const PLAIN_LIMIT = 4000;
export const CAPTION_LIMIT = 1024; // per photo/video/document caption
export const MAX_DOWNLOAD = 20 * 1024 * 1024; // what getFile serves bots
export const MAX_UPLOAD = 50 * 1024 * 1024;
export const POLL_SECONDS = 50;
export const GROUPS_PER_PERSON = 20;
export const GROUP_WAIT = 1.0; // seconds to collect the photos of an album into one message
export const ALLOWED_UPDATES = ['message', 'edited_message', 'callback_query', 'my_chat_member', 'guest_message'];
const MEMBER = ['member', 'administrator', 'creator', 'restricted'];
// The caps of what is kept (oldest first out; a topic's kind is never evicted). A mirrored thread is read back whole:
// keep it long. The message -> thread index is kept apart from the logs so that old replies still find their task.
export const LIMITS = {
  logPerThread: 500,
  logThreads: 300,
  logText: 4096,
  indexMax: 20000,
  peopleMax: 3000,
  valuesMax: 4000,
  kindsMax: 5000,
  callbacksMax: 500,
  headsMax: 2000,
  originsMax: 5000,
  keptMax: 1000,
};

// Slack reaction names -> the emoji Telegram lets a bot react with (anything else is silently skipped).
export const REACTIONS: Readonly<Record<string, string>> = {
  eyes: '👀',
  white_check_mark: '👍',
  heavy_check_mark: '👍',
  '+1': '👍',
  thumbsup: '👍',
  '-1': '👎',
  thumbsdown: '👎',
  x: '👎',
  fire: '🔥',
  tada: '🎉',
  pray: '🙏',
  heart: '❤',
  hundred: '💯',
  thinking_face: '🤔',
  ok_hand: '👌',
  pencil2: '✍',
  zap: '⚡',
  trophy: '🏆',
  handshake: '🤝',
  robot_face: '👾',
};

// Guest mode (Bot API 10.0, on in @BotFather): someone mentions the bot, or replies to its message, in a chat it isn't a
// member of. Its store rows (pruned after GUEST_KEEP):
const GUEST_PREFIX = 'tg:guest:';
const GUEST_STATE = 'tg:guest:chat:'; // a guest chat (guest_...) -> its reply to the latest mention and the turn's state
const GUEST_CONV = 'tg:guest:conv:'; // a conversation in a chat the bot is a guest in -> the message that started its task
const GUEST_MSG = 'tg:guest:msg:'; // a mention (chat:message) -> its conversation
const GUEST_LAST = 'tg:guest:last:'; // a chat -> its latest conversation (a reply to the bot's own reply continues it)
const GUEST_KEEP = 14 * 86400;
const GUEST_CH = 'guest_'; // a guest conversation is a chat of its own: guest_<chat>_<conversation>

function guestChannel(conv: string): string {
  return GUEST_CH + conv.replace(/[^0-9A-Za-z-]/g, '_');
}

// A guest conversation's reply as stored under GUEST_STATE. Rows from before `state` carry flags instead (answered,
// closed), read into the state they meant.
const GuestRow = z.object({
  state: z.enum(['held', 'shown', 'answered', 'moved']).optional(),
  qid: z.string().optional(), // the mention's query, until it is answered
  inline: z.string().nullish(), // the reply (an inline message) once it is out; null when Telegram refused it
  where: z.string().default(''),
  at: z.number().default(0),
  ts: z.coerce.string().default('0'), // the mention's id in the log: entries after it are this turn's
  shown: z.string().default(''), // what the reply shows now
  private: z.boolean().default(false), // the mention came from a private chat between two people
  next: z.string().optional(), // once moved: the conversation that goes on in its chat
  answered: z.boolean().optional(),
  closed: z.boolean().optional(),
});

interface GuestReply {
  state: GuestState;
  qid: string;
  inline: string;
  where: string;
  at: number;
  ts: string;
  shown: string;
  private: boolean;
  next: string;
}

function guestReply(row: z.output<typeof GuestRow>): GuestReply {
  const legacy: GuestState = row.closed ? 'moved' : row.answered ? 'answered' : row.qid ? 'held' : 'shown';
  return {
    state: GUEST.first(row.state ?? legacy),
    qid: row.qid ?? '',
    inline: row.inline ?? '',
    where: row.where,
    at: row.at,
    ts: row.ts,
    shown: row.shown,
    private: row.private,
    next: row.next ?? '',
  };
}
const RICH_MEDIA_MAX = 50; // per rich message
const RICH_LINK: Readonly<Record<string, string>> = {
  photo: 'photo',
  video: 'video',
  animation: 'video',
  audio: 'audio',
  document: 'document',
};
const GUEST_ENDS: Readonly<Record<string, string>> = {
  failed: ':x: That failed.',
  stopped: 'Stopped.',
  asked: 'I need a word with my owner first; the answer comes here.',
};

const NO_FALLBACK =
  /chat not found|blocked|kicked|thread|rights|deactivated|forbidden|message to edit|can.t be edited/i;
const DONE = /^[^\p{L}\p{N}]*(done|close|خلاص|اقفل|سكر|انتهينا)[^\p{L}\p{N}]*$/iu; // "@bot done" in a group topic closes it
const MENTION_LINK = /\]\(tg:\/\/user\?id=/;

export class TelegramError extends Error {
  readonly method: string;
  readonly code: number;
  readonly description: string;
  readonly retryAfter: number;

  constructor(method: string, code: number, description: string, retryAfter = 0) {
    super(`${method}: ${description}`);
    this.name = 'TelegramError';
    this.method = method;
    this.code = code;
    this.description = description;
    this.retryAfter = retryAfter;
  }
}

export interface CallOptions {
  files?: Record<string, readonly [name: string, data: Uint8Array]>; // sent as multipart/form-data
  timeout?: number; // seconds
  wait?: boolean; // false: raise on flood control instead of sleeping (calls made while ingesting updates)
}
export type Caller = (method: string, params: Json, opts: CallOptions) => Promise<unknown>;
export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
export interface Store {
  storeAll(): Record<string, unknown>;
  storePut(values: Readonly<Record<string, unknown>>): void;
  storeDelete(keys: readonly string[]): void;
  event(kind: string, title: string, opts?: { detail?: unknown }): void;
}
export interface TelegramOptions {
  call?: Caller; // stands in for the Bot API (a test's fake)
  fetch?: Fetcher; // the HTTP client of call() and file downloads
  api?: string;
  token?: string;
  store?: Store;
  files?: string; // where downloads are saved (FILES)
  groupWait?: number;
  sleep?: (seconds: number) => Promise<void>;
}

interface Me {
  id: string;
  username: string;
  name: string;
  topics: boolean;
  at: number;
}
interface PersonRow {
  id: string;
  name: string;
  username: string;
  bot: boolean;
  dm: boolean;
  groups: string[];
}
interface ChatRow {
  id: string;
  name: string;
  type: string;
  username: string;
  forum: boolean;
  member: boolean;
  trusted: boolean;
}
interface Entry {
  id: string;
  user: string;
  name: string;
  bot: boolean;
  me: boolean;
  text: string;
  at: number;
  files: Json[];
  mentioned?: boolean;
  upload?: boolean;
  file?: Json; // a guest reply's file already on Telegram: {kind, id}
  edited?: boolean;
  keep?: boolean;
}
type Route = Json & { chat_id: number | string };

// A thinking line shown as Telegram's own status (a draft in a private chat, "typing…" in a group), not as a message.
const LIVE = 'live:'; // the ts of such a line
const THINKING = ':seedling:'; // what a thinking step starts with
const TYPING_EVERY = 4; // seconds: a chat action lasts 5
const DRAFT_EVERY = 20; // seconds: a draft lasts 30
interface Live {
  route: Route;
  thread: string | null;
  dm: boolean;
  draftId: number;
  text: string;
  sent: number;
}
type Job = () => Promise<void>;

function rec(v: unknown): Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Json) : {};
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function arr(v: unknown): Json[] {
  return Array.isArray(v) ? v.map(rec) : [];
}

// An id as the Bot API's integer, or throws (Python's int()).
function int(v: string | number): number {
  const s = String(v).trim();
  if (!/^[-+]?\d+$/.test(s)) throw new Error(`invalid literal for int(): '${s}'`);
  return Number(s);
}

// An id (or any plain value) from the Bot API's JSON as text; '' for anything else.
function idOf(v: unknown): string {
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean'
    ? String(v)
    : '';
}

// The first `n` characters (code points, as the Bot API counts them).
function head(s: string, n: number): string {
  return Array.from(s).slice(0, n).join('');
}

function now(): number {
  return Date.now() / 1000;
}

// A key of two ids (chat ids and message ids never hold a space).
function pair(a: string, b: string): string {
  return `${a} ${b}`;
}

function unpair(key: string): [string, string] {
  const at = key.indexOf(' ');
  return [key.slice(0, at), key.slice(at + 1)];
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// A sent message's file as rich media can reuse it: {kind, id} (the largest photo size), or null.
function fileRef(m: Json): Json | null {
  const photo = arr(m['photo']).at(-1);
  if (photo) return { kind: 'photo', id: photo['file_id'] };
  for (const kind of ['video', 'animation', 'audio', 'document']) {
    const d = rec(m[kind]);
    if (d['file_id']) return { kind, id: d['file_id'] };
  }
  return null;
}

// Rich Markdown for files already on Telegram -> [the InputRichMessageMedia list, the blocks that show them].
function mediaBlocks(all: readonly Json[]): [Json[], string] {
  const files = all.filter((f) => f['id'] && RICH_LINK[str(f['kind'])]).slice(0, RICH_MEDIA_MAX);
  const media = files.map((f, i) => ({ id: `m${i}`, media: { type: f['kind'], media: f['id'] } }));
  const visual: string[] = [];
  const rest: string[] = [];
  files.forEach((f, i) => {
    const kind = str(f['kind']);
    (['photo', 'video', 'animation'].includes(kind) ? visual : rest).push(`![](tg://${RICH_LINK[kind]}?id=m${i})`);
  });
  const shown = visual.length > 1 ? `<tg-collage>\n${visual.join('\n')}\n</tg-collage>` : visual.join('\n');
  return [media, [shown, ...rest].filter(Boolean).join('\n\n')];
}

function kindOf(path: string): 'photo' | 'video' | 'document' {
  const ext = extname(path).toLowerCase();
  if (['.png', '.jpg', '.jpeg'].includes(ext)) return 'photo';
  if (Bun.file(path).type.startsWith('video/mp4') || ['.mp4', '.mov'].includes(ext)) return 'video';
  return 'document';
}

function multipart(params: Json, files: NonNullable<CallOptions['files']>): [Uint8Array, string] {
  const boundary = randomUUID().replaceAll('-', '');
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  for (const [k, v] of Object.entries(params)) {
    const val = typeof v === 'string' ? v : JSON.stringify(v);
    parts.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${val}\r\n`));
  }
  for (const [k, [fname, data]] of Object.entries(files)) {
    const safe = fname.replace(/["\r\n]/g, '_');
    parts.push(
      enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${k}"; filename="${safe}"\r\n` +
          'Content-Type: application/octet-stream\r\n\r\n',
      ),
      data,
      enc.encode('\r\n'),
    );
  }
  parts.push(enc.encode(`--${boundary}--\r\n`));
  return [Buffer.concat(parts), `multipart/form-data; boundary=${boundary}`];
}

export class TelegramTransport implements Transport {
  readonly APP = 'Telegram' as const;
  readonly ACTS_AS_OWNER = false;
  readonly HISTORY = false;
  readonly KNOWS_DELETIONS = false; // the Bot API never reports a deleted message: one missing from the log is just old
  readonly PUBLIC_BOT = true; // anyone can find the bot and write to it
  readonly TOPICS = true; // a private-chat topic is a task's thread
  readonly GROUP_TOPICS = true; // so is a topic of a forum group
  readonly OWN_ACCOUNT = false;
  readonly REPLIES_ONLY = false;
  readonly TRIGGER = false;
  readonly NATIVE = true;
  readonly GROUP_DIRECT = true;
  readonly TEAM_GROUPS = true;
  readonly GROUP_ACCESS = true;
  readonly GUEST_FILES = true;
  readonly AUTO_SETTLE = true;
  readonly ROUTE_BY_NAME = true;
  readonly AUTO_REPLY = true;
  readonly GONE = ['message to edit not found']; // Telegram's errors meaning the message to change no longer exists

  readonly limits = { ...LIMITS }; // a test lowers them
  groupWait: number;
  private readonly caller: Caller | null;
  private readonly http: Fetcher;
  private readonly api: string;
  private readonly store: Store;
  private readonly files: string;
  private readonly sleeper: (seconds: number) => Promise<void>;
  private tokenValue: string;

  me: Me | null = null; // who the bot is (getMe); a test changes when it was read
  private workspaceUrl = '';
  private handlers: OnMessage[] = [];
  private watchers: OnChange[] = [];
  readonly actions: [Matcher, OnAction][] = []; // every button handler, as registered
  offset = 0;
  readonly logs = new Map<string, Entry[]>(); // 'chat thread' (thread '' = the chat's top level) -> its entries
  readonly index = new Map<string, string>(); // 'chat message' -> thread or ''; persisted per chat, not with the logs
  private readonly kept = new Set<string>(); // logs of mirrored threads ('chat thread'): never evicted, nor their roots
  private readonly mine = new Set<string>(); // logs the bot has written in: the last ones to be evicted
  readonly cbs: string[] = []; // ids of the button presses handled (Telegram redelivers an unconfirmed update)
  private readonly tagged: string[] = []; // messages whose edit added the bot's tag, already handed on
  readonly kinds = new Map<string, string>(); // 'chat:thread' -> 'topic' | 'reply'
  private readonly origin = new Map<string, string>(); // 'chat:thread' -> the message that started it, outside it
  readonly heads = new Map<string, string>(); // 'chat:topic' -> the message startThread posted first in it
  private readonly people = new Map<string, PersonRow>(); // uid -> who, with the groups they were seen in
  readonly chats = new Map<string, ChatRow>(); // chat id -> the group, trusted when the owner added the bot
  readonly values = new Map<string, [string, string]>(); // button id -> [action, value]
  readonly groups = new Map<string, Message>(); // 'chat album' -> the album's first message, while it collects
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly saved = new Map<string, string>(); // downloaded path -> its file_id
  private readonly looking = new Set<string>(); // chats whose details are being fetched
  private readonly dirty = new Set<string>(); // 'meta', 'people', 'values', 'idx <chat>', 'log <chat> <thread>'
  private readonly gone = new Set<string>(); // logs evicted, their rows to delete
  private flushedAt = 0;
  private lastOk = 0;
  private pollError = ''; // why the last getUpdates failed; '' once one succeeds
  loaded = false; // the store was read (a test sets it back to read it again)
  private stopped = false;
  private wake: (() => void) | null = null;
  private abort = new AbortController();
  private failedWhy = ''; // why the last send failed, for lastError()
  readonly live = new Map<string, Live>(); // live ts -> the status being shown
  adminsTtl = 300; // seconds a group's admin list is trusted before it is fetched again
  private readonly admins = new Map<string, [number, Set<string>]>(); // group -> [fetched at, its admins' ids]
  private readonly asks = new Map<string, string>(); // 'chat:thread' -> the newest message that addressed the bot there
  private liveIds = (Math.floor(Date.now() / 1000) % 1_000_000) * 1000;
  private liveLoop: ReturnType<typeof setInterval> | null = null;
  private lineOf: (ts: string) => { thread: string | null } | null = () => null; // a task still showing this line
  // Seconds a guest query is held for the answer itself; past it a bare "…" answers it and the answer replaces that.
  // Telegram does not say how long a query stays answerable (config.GUEST_HOLD). A test holds it until the answer.
  guestHold = config.GUEST_HOLD;
  private readonly guests = new Map<string, GuestReply | null>(); // guest chat -> its reply (null: none stored)
  private readonly guestLines = new Map<string, string>(); // a thinking line's ts -> its guest chat
  private guestLastTs = 0;
  private guestChain: Promise<unknown> = Promise.resolve(); // one change to a guest reply at a time

  constructor(opts: TelegramOptions = {}) {
    this.caller = opts.call ?? null;
    this.http = opts.fetch ?? ((url, init) => fetch(url, init));
    this.api = opts.api ?? API;
    this.tokenValue = opts.token ?? '';
    this.store = opts.store ?? config.COMP;
    this.files = opts.files ?? FILES;
    this.groupWait = opts.groupWait ?? GROUP_WAIT;
    this.sleeper = opts.sleep ?? ((s) => Bun.sleep(s * 1000));
  }

  // Forget everything but the registered handlers (a test's fresh start); the next use reads the store again.
  reset(): void {
    this.me = null;
    this.workspaceUrl = '';
    this.offset = 0;
    for (const m of [this.logs, this.index, this.kinds, this.origin, this.heads, this.people, this.chats, this.values])
      m.clear();
    for (const s of [this.kept, this.mine, this.looking, this.dirty, this.gone]) s.clear();
    this.groups.clear();
    this.guests.clear();
    this.guestLines.clear();
    this.guestChain = Promise.resolve();
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.saved.clear();
    this.cbs.length = 0;
    this.tagged.length = 0;
    this.flushedAt = 0;
    this.lastOk = 0;
    this.pollError = '';
    this.loaded = false;
    this.stopped = false;
    this.failedWhy = '';
    this.live.clear();
    this.liveIdle();
    this.admins.clear();
    this.asks.clear();
  }

  // --- Bot API ------------------------------------------------------------------------------------------------------

  private token(): string {
    if (!this.tokenValue) this.tokenValue = secret(TOKEN_FILES['telegram'] ?? 'telegram-bot-token.txt');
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
    return s.replace(/bot\d+:[\w-]+/g, 'bot<token>');
  }

  async sleep(seconds: number): Promise<void> {
    await this.sleeper(seconds);
  }

  // One Bot API request; resolves to its `result`, throws TelegramError. Flood control (429) is waited out and retried
  // (up to a minute, three times) unless opts.wait is false.
  async call(method: string, params: Json = {}, opts: CallOptions = {}): Promise<unknown> {
    const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== null && v !== undefined));
    if (this.caller) return this.caller(method, clean, opts);
    const url = `${this.api}/bot${this.token()}/${method}`;
    const wait = opts.wait ?? true;
    for (let attempt = 0; attempt < 4; attempt++) {
      const [data, ctype] = opts.files ? multipart(clean, opts.files) : [JSON.stringify(clean), 'application/json'];
      let body: Json;
      try {
        const res = await this.http(url, {
          method: 'POST',
          body: data,
          headers: { 'Content-Type': ctype },
          signal: AbortSignal.any([AbortSignal.timeout((opts.timeout ?? 30) * 1000), this.abort.signal]),
        });
        if (res.ok) body = rec(await res.json());
        else {
          const text = await res.text();
          try {
            body = rec(JSON.parse(text));
          } catch {
            body = { ok: false, error_code: res.status, description: `HTTP ${res.status}` };
          }
        }
      } catch (error) {
        throw new TelegramError(method, 0, this.scrub(error));
      }
      if (body['ok']) return body['result'];
      const retry = Number(rec(body['parameters'])['retry_after'] ?? 0) || 0;
      if (body['error_code'] === 429 && wait && attempt < 3 && retry <= 60) {
        log.warn(`telegram ${method}: flood control, waiting ${retry} s`);
        await this.sleep(retry + 0.5);
        continue;
      }
      throw new TelegramError(
        method,
        Number(body['error_code'] ?? 0) || 0,
        this.scrub(str(body['description'])),
        retry,
      );
    }
    throw new TelegramError(method, 429, 'too many requests');
  }

  // The bytes of a getFile path. The URL carries the token: never log it.
  async fetchBytes(filePath: string): Promise<Uint8Array> {
    const res = await this.http(`${this.api}/file/bot${this.token()}/${filePath}`, {
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error(`HTTP Error ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  // --- persisted state ------------------------------------------------------------------------------------------------

  load(): void {
    if (this.loaded) return;
    this.loaded = true;
    let rows: Record<string, unknown>;
    try {
      rows = Object.fromEntries(Object.entries(this.store.storeAll()).filter(([k]) => k.startsWith('tg:')));
    } catch (error) {
      log.warn('telegram state unavailable:', String(error).slice(0, 80));
      return;
    }
    const meta = rec(rows['tg:meta']);
    this.offset = Number(meta['offset'] ?? 0) || 0;
    for (const [k, v] of Object.entries(rec(meta['kinds']))) this.kinds.set(k, String(v));
    for (const [k, v] of Object.entries(rec(meta['origin']))) this.origin.set(k, String(v));
    for (const [k, v] of Object.entries(rec(meta['heads']))) this.heads.set(k, String(v));
    for (const kt of Array.isArray(meta['kept']) ? (meta['kept'] as unknown[][]) : [])
      this.kept.add(pair(String(kt[0]), String(kt[1])));
    for (const [k, v] of Object.entries(rec(meta['chats']))) this.chats.set(k, v as ChatRow);
    const cbs = Array.isArray(meta['cbs']) ? meta['cbs'].map(String) : [];
    this.cbs.splice(0, this.cbs.length, ...cbs.slice(-this.limits.callbacksMax));
    for (const [k, v] of Object.entries(rec(rows['tg:people']))) this.people.set(k, v as PersonRow);
    for (const [k, v] of Object.entries(rec(rows['tg:values']))) this.values.set(k, v as [string, string]);
    for (const [k, entries] of Object.entries(rows)) {
      if (!k.startsWith('tg:log:')) continue;
      const rest = k.slice(7);
      const at = rest.indexOf(':');
      const [cid, thread] = at < 0 ? [rest, ''] : [rest.slice(0, at), rest.slice(at + 1)];
      const list = (Array.isArray(entries) ? entries : []) as Entry[];
      this.logs.set(pair(cid, thread), list);
      for (const e of list) this.index.set(pair(cid, e.id), thread);
      if (list.some((e) => e.me)) this.mine.add(pair(cid, thread));
    }
    for (const [k, idx] of Object.entries(rows)) {
      if (!k.startsWith('tg:idx:')) continue;
      const cid = k.slice(7);
      for (const [mid, th] of Object.entries(rec(idx))) this.index.set(pair(cid, mid), th ? idOf(th) : '');
    }
    cap(this.index, this.limits.indexMax);
  }

  flush(force = false): void {
    if (!this.dirty.size && !this.gone.size) return;
    if (!force && now() - this.flushedAt < 3) return;
    const items: Json = {};
    for (const d of this.dirty) {
      if (d === 'meta') {
        items['tg:meta'] = {
          offset: this.offset,
          kinds: Object.fromEntries(this.kinds),
          origin: Object.fromEntries(this.origin),
          heads: Object.fromEntries(this.heads),
          kept: [...this.kept].map(unpair).sort((a, b) => (a[0] + '\u0000' + a[1] < b[0] + '\u0000' + b[1] ? -1 : 1)),
          chats: Object.fromEntries(this.chats),
          cbs: [...this.cbs],
        };
      } else if (d === 'people') items['tg:people'] = Object.fromEntries(this.people);
      else if (d === 'values') items['tg:values'] = Object.fromEntries(this.values);
      else if (d.startsWith('idx ')) {
        const cid = d.slice(4);
        const rows: Json = {};
        for (const [k, t] of this.index) {
          const [c, m] = unpair(k);
          if (c === cid) rows[m] = t ? Number(t) : 0;
        }
        items[`tg:idx:${cid}`] = rows;
      } else {
        const [cid, thread] = unpair(d.slice(4));
        const list = this.logs.get(pair(cid, thread));
        if (list) items[`tg:log:${cid}:${thread}`] = list;
      }
    }
    const gone = [...this.gone].map((k) => {
      const [c, t] = unpair(k);
      return `tg:log:${c}:${t}`;
    });
    const payload = JSON.parse(JSON.stringify(items)) as Json;
    this.dirty.clear();
    this.gone.clear();
    this.flushedAt = now();
    try {
      this.store.storePut(payload);
      if (gone.length) this.store.storeDelete(gone);
    } catch (error) {
      log.warn('telegram state not saved:', String(error).slice(0, 80));
    }
  }

  // Remember which thread a message belongs to (so a reply to it finds its task).
  private indexAdd(cid: string, mid: string, thread: string): void {
    const k = pair(cid, mid);
    if (this.index.get(k) !== thread) {
      this.index.delete(k); // newest last
      this.index.set(k, thread);
      this.dirty.add(`idx ${cid}`);
    }
    for (const oldest of this.index.keys()) {
      if (this.index.size <= this.limits.indexMax) break;
      this.index.delete(oldest);
      this.dirty.add(`idx ${unpair(oldest)[0]}`);
    }
  }

  private logAdd(cid: string, thread: string | null, entry: Entry): void {
    const th = thread ?? '';
    const key = pair(cid, th);
    let list = this.logs.get(key);
    if (!list) {
      list = [];
      this.logs.set(key, list);
    }
    list.push({ ...entry, text: (entry.text || '').slice(0, this.limits.logText) });
    this.indexAdd(cid, entry.id, th);
    if (entry.me) this.mine.add(key);
    while (list.length > this.limits.logPerThread) {
      // its index entry stays: replies to it still resolve; a pinned root (see keep) stays too
      const i = list.findIndex((e) => !e.keep);
      list.splice(i < 0 ? 0 : i, 1);
    }
    this.dirty.add(`log ${key}`);
    while (this.logs.size > this.limits.logThreads) {
      // unrelated chatter goes first: logs the bot never wrote in, then the least recently used
      let oldest = '';
      let best: [number, number, number] | null = null;
      for (const [k, entries] of this.logs) {
        const score: [number, number, number] = [
          this.pinned(k) ? 1 : 0,
          this.mine.has(k) ? 1 : 0,
          entries.at(-1)?.at ?? 0,
        ];
        if (
          !best ||
          score[0] < best[0] ||
          (score[0] === best[0] && (score[1] < best[1] || (score[1] === best[1] && score[2] < best[2])))
        ) {
          best = score;
          oldest = k;
        }
      }
      this.logs.delete(oldest);
      this.mine.delete(oldest);
      this.kept.delete(oldest);
      this.gone.add(oldest);
      this.dirty.delete(`log ${oldest}`);
    }
  }

  // A log that must outlive unrelated chatter: a mirrored thread's, or one holding a pinned root.
  private pinned(key: string): boolean {
    return this.kept.has(key) || (this.logs.get(key) ?? []).some((e) => e.keep);
  }

  // Never let the log of this thread, or the message that started it (it may live in the chat's top-level log: see
  // origin), fall out of the capped log: the mirror compares a copy with them.
  keep(channel: string, thread: string): void {
    const cid = String(channel);
    const th = String(thread || '');
    const key = pair(cid, th);
    if (!this.kept.has(key)) {
      this.kept.add(key);
      this.dirty.add('meta');
      while (this.kept.size > this.limits.keptMax) {
        let victim = '';
        let at = Infinity;
        for (const k of this.kept) {
          const last = this.logs.get(k)?.at(-1)?.at ?? 0;
          if (last < at) {
            at = last;
            victim = k;
          }
        }
        this.kept.delete(victim);
      }
    }
    const roots = new Set([th, this.origin.get(`${cid}:${th}`)].filter((x): x is string => Boolean(x)));
    for (const e of this.logs.get(pair(cid, '')) ?? []) {
      if (roots.has(e.id) && !e.keep) {
        e.keep = true;
        this.dirty.add(`log ${pair(cid, '')}`);
      }
    }
  }

  setKind(cid: string, thread: string, kind: 'topic' | 'reply'): void {
    const k = `${cid}:${thread}`;
    if (this.kinds.get(k) === kind) return;
    this.kinds.delete(k);
    this.kinds.set(k, kind);
    while (this.kinds.size > this.limits.kindsMax) {
      // never a topic: forgetting one would post into it as a reply in the main chat
      const victim = [...this.kinds].find(([, v]) => v !== 'topic')?.[0];
      if (victim === undefined) break;
      this.kinds.delete(victim);
    }
    this.dirty.add('meta');
  }

  // Remember a person (dm: they have a private chat with the bot; group: a group they were seen in).
  private see(user: Json, dm: boolean | null = null, group: string | null = null): void {
    const uid = String(user['id']);
    const old = this.people.get(uid);
    const full = [str(user['first_name']), str(user['last_name'])].filter(Boolean).join(' ');
    const next: PersonRow = {
      id: uid,
      name: full || str(user['username']) || uid,
      username: str(user['username']),
      bot: Boolean(user['is_bot']),
      dm: dm ?? old?.dm ?? false,
      groups: old?.groups ?? [],
    };
    if (group && !next.groups.includes(group)) next.groups = [...next.groups, group].slice(-GROUPS_PER_PERSON);
    if (old && Bun.deepEquals(next, old)) return;
    this.people.set(uid, next);
    const owner = ownerIn('telegram');
    for (const k of this.people.keys()) {
      if (this.people.size <= this.limits.peopleMax) break;
      if (k !== owner) this.people.delete(k);
    }
    this.dirty.add('people');
  }

  // While group_access is on, anyone writing in a group the owner added the bot to may give it work there: worked out
  // per ask, never written to the access list, so turning it off takes it back at once.
  accessIn(channel: string, user: string): boolean {
    const cid = String(channel);
    if (config.dryRun() || this.isDm(cid) || this.isGuest(cid) || this.people.get(String(user))?.bot) return false;
    return Boolean(this.chats.get(cid)?.trusted) && config.feature('telegram', 'group_access') === true;
  }

  private seeChat(chat: Json, member = true, trusted: boolean | null = null): void {
    if (chat['type'] === 'private') return;
    const cid = String(chat['id']);
    const next: ChatRow = {
      id: cid,
      name: str(chat['title']) || str(chat['username']) || cid,
      type: str(chat['type']),
      username: str(chat['username']),
      forum: Boolean(chat['is_forum']),
      member,
      trusted: trusted ?? this.chats.get(cid)?.trusted ?? false,
    };
    const old = this.chats.get(cid);
    if (old && Bun.deepEquals(next, old)) return;
    this.chats.set(cid, next);
    this.dirty.add('meta');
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

  // fn(channel, ts) after the companion posts, edits or uploads anything (ts: the message, or its thread), and for
  // every message Telegram reports (ts: its thread, else the message).
  onChange(fn: OnChange): void {
    this.watchers.push(fn);
  }

  // --- connection -----------------------------------------------------------------------------------------------------

  private async fetchMe(wait = true): Promise<void> {
    const r = rec(await this.call('getMe', {}, { wait }));
    this.me = {
      id: String(r['id']),
      username: str(r['username']),
      name: str(r['first_name']),
      topics: Boolean(r['has_topics_enabled']),
      at: now(),
    };
  }

  private async ensureMe(): Promise<Me> {
    if (!this.me) await this.fetchMe(false); // may run while ingesting: never sleep on flood control
    return this.me as Me;
  }

  // Does the bot have topic mode in private chats (re-read hourly: @BotFather can switch it), and does the owner want
  // topics as task threads (the channel's feature on the hub)?
  async topicsOn(): Promise<boolean> {
    if (now() - (this.me?.at ?? 0) > 3600) {
      try {
        await this.fetchMe();
      } catch {
        // keep what was known
      }
    }
    return Boolean(this.me?.topics) && Boolean(config.feature('telegram', 'topics'));
  }

  // Check the token, drop any webhook (long polling needs none) and load what was persisted.
  async connect(): Promise<string> {
    this.load();
    await this.fetchMe();
    const me = this.me as Me;
    try {
      await this.call('deleteWebhook');
    } catch (error) {
      if (!(error instanceof TelegramError)) throw error;
      log.warn('telegram: could not delete the webhook:', error.message);
    }
    const owner = ownerIn('telegram');
    if (!/^\d+$/.test(owner)) {
      log.warn(
        "telegram: owner.txt should hold the owner's numeric Telegram user id (message @userinfobot to find it)",
      );
    } else if (!this.people.has(owner)) {
      // mentions use their name: learn it before they have written
      try {
        const who = await this.call('getChat', { chat_id: int(owner) });
        if (typeof who === 'object' && who !== null && (str(rec(who)['type']) || 'private') === 'private')
          this.see({ ...rec(who), id: int(owner) });
      } catch (error) {
        log.warn('telegram: could not look up the owner:', this.scrub(error).slice(0, 80));
      }
    }
    if (!me.topics)
      log.info(`telegram: topics are off for private chats with @${me.username}, so each task becomes a reply chain`);
    this.workspaceUrl = me.username ? `https://t.me/${me.username}` : '';
    return this.workspaceUrl;
  }

  workspace(): string {
    return this.workspaceUrl;
  }

  // What the bot's setup lacks: topics in private chats (one conversation per task), a numeric owner id.
  async checkSetup(): Promise<Problem[]> {
    const out: Problem[] = [];
    if (this.me && !(await this.topicsOn())) {
      out.push([
        `Topics are off for private chats with @${this.me.username || 'the bot'}, so every task becomes a reply chain in one conversation`,
        'Turn on topics for private chats in @BotFather (Bot Settings), then restart the companion.',
      ]);
    }
    if (!/^\d+$/.test(ownerIn('telegram'))) {
      out.push([
        "The owner is not a numeric Telegram user id, so the bot can't tell who the owner is",
        "Put the owner's numeric user id in owner.txt (message @userinfobot to find it).",
      ]);
    }
    return out;
  }

  // Wait `seconds`, or less when close() stops the loop.
  async stopWait(seconds: number): Promise<void> {
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, seconds * 1000);
      this.wake = () => {
        clearTimeout(t);
        resolve();
      };
    });
    this.wake = null;
  }

  // Long-poll getUpdates until close(): a connection loop, backing off on errors.
  async serve(): Promise<void> {
    this.load();
    await this.ensureMe();
    this.stopped = false;
    this.abort = new AbortController();
    let wait = 1;
    while (this.running()) {
      try {
        await this.pollOnce();
        wait = 1;
      } catch (error) {
        if (!this.running()) break;
        if (error instanceof TelegramError) {
          if (error.code === 409) {
            log.warn('telegram: another process is polling this bot (or a webhook is set):', error.message);
            wait = 10;
          } else if (error.code === 401 || error.code === 404) {
            log.error('telegram: the bot token was refused:', error.message);
            wait = 60;
          } else {
            log.warn('telegram polling failed:', error.message);
            wait = Math.min(wait * 2, 30);
          }
          this.pollError = this.scrub(error).slice(0, 200); // the hub shows it while the channel is down
          await this.stopWait(wait);
        } else {
          log.warn('telegram update failed:', this.scrub(error));
          await this.stopWait(2);
        }
      }
    }
  }

  private running(): boolean {
    return !this.stopped;
  }

  async pollOnce(timeout = POLL_SECONDS): Promise<void> {
    const ups = arr(
      await this.call(
        'getUpdates',
        { offset: this.offset || null, timeout, limit: 100, allowed_updates: ALLOWED_UPDATES },
        { timeout: timeout + 15 },
      ),
    );
    this.lastOk = now();
    this.pollError = '';
    for (const u of ups) {
      let job: Job | null = null;
      try {
        job = await this.ingest(u);
      } catch (error) {
        log.warn('telegram update dropped:', this.scrub(error));
      }
      if (job) this.run(job);
    }
    if (ups.length) {
      this.offset = Math.max(...ups.map((u) => Number(u['update_id']))) + 1;
      this.dirty.add('meta');
    }
    this.flush(ups.length > 0);
  }

  // A handler's job in the background, the token scrubbed from what its failure logs.
  private run(job: Job): void {
    later('telegram handler', async () => {
      try {
        await job();
      } catch (error) {
        throw new Error(this.scrub(error), { cause: error });
      }
    });
  }

  // Process one update and wait for its handler (what the poll loop does, minus running it in the background).
  async handleUpdate(update: Json): Promise<void> {
    const job = await this.ingest(update);
    if (job) await job();
  }

  close(): Promise<void> {
    this.stopped = true;
    this.liveIdle();
    this.abort.abort();
    this.wake?.();
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.flush(true);
    return Promise.resolve();
  }

  connected(): boolean {
    return Boolean(this.lastOk) && now() - this.lastOk < 2 * POLL_SECONDS + 30;
  }

  connectionError(): string {
    return this.pollError;
  }

  // Has the owner pressed Start on the bot? Until then it can't write to them (Telegram bots never write first).
  paired(): boolean {
    return Boolean(this.people.get(ownerIn('telegram'))?.dm);
  }

  pairingDetail(): string {
    return '';
  }

  // Nothing to hand on: Telegram keeps an update until the bot confirms it, so no message is ever missed.
  async replay(_channel?: string): Promise<void> {
    // nothing
  }

  onMessage(handler: OnMessage): void {
    this.handlers.push(handler);
  }

  onAction(matcher: Matcher, handler: OnAction): void {
    this.actions.push([matcher, handler]);
  }

  // --- incoming -------------------------------------------------------------------------------------------------------

  // Record an update; the job that calls the registered handlers, or null.
  async ingest(u: Json): Promise<Job | null> {
    if ('callback_query' in u) return this.ingestCallback(rec(u['callback_query']));
    if ('my_chat_member' in u) {
      await this.onMember(rec(u['my_chat_member']));
      return null;
    }
    if ('guest_message' in u) return this.onGuest(rec(u['guest_message']));
    if ('edited_message' in u) return this.onEdit(rec(u['edited_message']));
    const m = u['message'] === undefined || u['message'] === null ? null : rec(u['message']);
    if (m && (m['migrate_to_chat_id'] || m['migrate_from_chat_id'])) {
      this.migrate(m); // a group became a supergroup: a service message with no words
      return null;
    }
    const msg = m ? await this.normalise(m) : null;
    if (!m || !msg) return null;
    if (this.isStart(msg)) {
      if (msg.user !== ownerIn('telegram')) return null; // a stranger's /start gets no answer at all
      return () => this.greet(msg.channel);
    }
    if (m['media_group_id'] && this.groupWait > 0) {
      this.collect(msg, idOf(m['media_group_id']));
      return null;
    }
    return () => this.deliver(msg);
  }

  private async deliver(msg: Message): Promise<void> {
    for (const handler of this.handlers) await handler(msg);
  }

  private async greet(channel: string): Promise<void> {
    await this.post(channel, null, `Hi, I am ${NAME}. Tell me what to work on.`);
  }

  private isStart(msg: Message): boolean {
    const user = escapeRe(this.me?.username || '-');
    return msg.dm && new RegExp(`^/start(@${user})?$`, 'i').test(msg.raw_text.trim());
  }

  // Photos of an album arrive as separate messages: hand them over as one.
  private collect(msg: Message, gid: string): void {
    const key = pair(msg.channel, gid);
    const first = this.groups.get(key);
    if (first) {
      first.files.push(...msg.files);
      first.mentioned = first.mentioned || msg.mentioned;
      if (msg.text && !first.text) {
        first.text = msg.text;
        first.raw_text = msg.raw_text;
      }
      return;
    }
    this.groups.set(key, msg);
    const t = setTimeout(() => {
      this.timers.delete(t);
      this.release(key);
    }, this.groupWait * 1000);
    this.timers.add(t);
  }

  private release(key: string): void {
    const msg = this.groups.get(key);
    this.groups.delete(key);
    if (msg) this.run(() => this.deliver(msg));
  }

  private async onMember(ev: Json): Promise<void> {
    const chat = rec(ev['chat']);
    const status = str(rec(ev['new_chat_member'])['status']);
    if (chat['type'] === 'private') {
      const uid = chat['id'];
      const frm = rec(ev['from']);
      this.see(
        frm['id'] === uid ? { ...frm, id: uid } : { id: uid, first_name: chat['first_name'] },
        !['kicked', 'left'].includes(status),
      );
    } else {
      const member = MEMBER.includes(status);
      const byOwner = String(rec(ev['from'])['id']) === ownerIn('telegram');
      const known = this.chats.get(String(chat['id']));
      if (member && !byOwner && !known?.trusted) {
        // anyone can add a bot to a group: only groups the owner added it to are kept (and offered on the hub)
        this.seeChat(chat, false, false);
        await this.leave(chat);
      } else {
        this.seeChat(chat, member, member && byOwner ? true : null);
      }
    }
    this.flush();
  }

  // A group upgraded to a supergroup gets a new chat id (the old one stops working): migrate_to_chat_id is sent in the
  // old chat, migrate_from_chat_id in the new one, both with the same news. The new id inherits what the old one had
  // (trust, member, name), so a group the owner added is not lost; a setting that holds the old id (a requests or
  // publish channel) is rewritten, and the hub gets an event. Tasks and polls already running keep the old id: they
  // were answered in the old chat and end there.
  private migrate(m: Json): void {
    const to = m['migrate_to_chat_id'];
    const oldId = String(to ? rec(m['chat'])['id'] : m['migrate_from_chat_id']);
    const newId = String(to || rec(m['chat'])['id']);
    const was = this.chats.get(oldId);
    if (!was || newId === oldId) return;
    const chat: ChatRow = { ...was, id: newId, type: 'supergroup', member: true };
    const known = this.chats.get(newId);
    if (known && Bun.deepEquals(known, chat)) return; // both of the news (old chat's, new chat's) came: done once
    this.chats.set(newId, chat);
    this.chats.set(oldId, { ...was, member: false }); // it can't be posted into any more
    this.dirty.add('meta');
    const moved = config.replaceChannel(oldId, newId);
    this.store.event('migrated', `${was.name || 'A group'} became a supergroup`, {
      detail:
        `Telegram gave it a new id (${newId}). ` +
        (moved.length
          ? `Rewrote the settings that held the old id: ${moved.join(', ')}. `
          : 'No setting held the old id. ') +
        'Tasks already running in it keep answering in the old chat id: start new ones in the supergroup.',
    });
    this.flush();
  }

  private async leave(chat: Json): Promise<void> {
    try {
      await this.call('leaveChat', { chat_id: int(String(chat['id'])) }, { wait: false });
      log.info('telegram: left a group the owner did not add me to:', str(chat['title']) || String(chat['id']));
    } catch (error) {
      log.warn('telegram: could not leave an untrusted group:', this.scrub(error).slice(0, 80));
    }
  }

  // The log entry of a message, where the log still has it. Exported for tests.
  entry(cid: string, mid: string): Entry | null {
    const th = this.index.get(pair(cid, mid));
    if (th === undefined) return null;
    return (this.logs.get(pair(cid, th)) ?? []).find((e) => e.id === mid) ?? null;
  }

  // An edited message: the log shows its new words (marked edited) and onChange tells the mirror; an edit that adds the
  // bot's tag is a new tagged message, handed on once.
  private async onEdit(m: Json): Promise<Job | null> {
    const chat = rec(m['chat']);
    const cid = String(chat['id']);
    const mid = String(m['message_id']);
    const next = str(m['text']) || str(m['caption']);
    const e = this.entry(cid, mid);
    const old = e ? e.text : null;
    if (e && !e.me) {
      e.text = next ? next.slice(0, this.limits.logText) : e.text;
      e.edited = true;
      this.dirty.add(`log ${pair(cid, this.index.get(pair(cid, mid)) ?? '')}`);
    }
    const th = this.index.get(pair(cid, mid));
    if (e && !e.me) {
      this.flush();
      this.changed(cid, th || mid);
    }
    const tag = `${cid}:${mid}`;
    if (!this.tagsMe(next) || this.tagsMe(old) || rec(m['from'])['is_bot'] || this.tagged.includes(tag)) return null;
    this.tagged.push(tag);
    this.tagged.splice(0, Math.max(0, this.tagged.length - 500));
    const msg = e
      ? this.message(cid, mid, th || null, e.user, e.text, e.files, true, chat['type'] === 'private', e.bot)
      : await this.normalise(m, true); // a message never seen: learn it as new
    if (!msg) return null;
    msg.mentioned = true;
    return () => this.deliver(msg);
  }

  private filesOf(m: Json): Json[] {
    const out: Json[] = [];
    const add = (d: Json, name: string, mime = ''): void => {
      out.push({ file_id: d['file_id'], name, size: d['file_size'] || 0, mime: str(d['mime_type']) || mime });
    };
    const photos = arr(m['photo']);
    if (photos.length) {
      const score = (s: Json): [number, number] => [
        Number(s['file_size'] || 0),
        Number(s['width'] || 0) * Number(s['height'] || 0),
      ];
      let p = photos[0] as Json;
      for (const s of photos.slice(1)) {
        const [a, b] = score(s);
        const [x, y] = score(p);
        if (a > x || (a === x && b > y)) p = s;
      }
      add(p, `photo_${str(p['file_unique_id']) || str(p['file_id']).slice(0, 10)}.jpg`, 'image/jpeg');
    }
    for (const [kind, ext] of [
      ['document', ''],
      ['video', '.mp4'],
      ['animation', '.mp4'],
      ['audio', '.mp3'],
      ['voice', '.ogg'],
      ['video_note', '.mp4'],
    ] as const) {
      const d = m[kind];
      if (!d) continue;
      const doc = rec(d);
      add(
        doc,
        str(doc['file_name']) || `${kind}_${str(doc['file_unique_id']) || str(doc['file_id']).slice(0, 10)}${ext}`,
      );
    }
    return out;
  }

  // The topic id, or the root of the reply chain; null for a top-level message.
  private threadOf(m: Json, chat: Json): string | null {
    const cid = String(chat['id']);
    const tid = m['message_thread_id'];
    const r = m['reply_to_message'];
    const forum = this.forumTopics(cid, chat);
    if (forum && r && !tid) {
      // a reply chain of its own (a posted report) or the pointer to a topic: its chain; anything else in General is a
      // new ask, and threadFor gives it a topic
      const rid = String(rec(r)['message_id']);
      const root = this.index.get(pair(cid, rid)) || rid;
      return this.kinds.has(`${cid}:${root}`) ? root : null;
    }
    if (tid) {
      const thread = idOf(tid);
      if (chat['type'] === 'private' || m['is_topic_message']) this.setKind(cid, thread, 'topic');
      return thread;
    }
    if (r && !('forum_topic_created' in rec(r))) {
      const rid = String(rec(r)['message_id']);
      const root = this.index.get(pair(cid, rid)) || rid;
      if (!this.kinds.has(`${cid}:${root}`)) this.setKind(cid, root, 'reply'); // never posted into as a topic
      return root;
    }
    return null;
  }

  // Are a group's topics the tasks' threads: a forum supergroup, and the owner's group_topics feature for this app on.
  private forumTopics(cid: string, chat?: Json): boolean {
    if (this.isDm(cid) || !(chat ? chat['is_forum'] : this.chats.get(cid)?.forum)) return false;
    return Boolean(config.feature('telegram', 'group_topics'));
  }

  private mentionRe(flags: string): RegExp | null {
    const user = this.me?.username;
    return user ? new RegExp(`(?<![\\p{L}\\p{N}_])@${escapeRe(user)}(?![\\p{L}\\p{N}_])`, `iu${flags}`) : null;
  }

  private tagsMe(text: string | null | undefined): boolean {
    const re = this.mentionRe('');
    return Boolean(re && text && re.test(text)) || callsName(text, config.callName('telegram'));
  }

  // The words addressed to the bot: without its @mention (or, with none, the name that opened them).
  private clean(text: string): string {
    const user = this.me?.username;
    const t = user
      ? text.replace(new RegExp(`(?<![\\p{L}\\p{N}_])@${escapeRe(user)}(?![\\p{L}\\p{N}_])[ \\t]*`, 'giu'), '')
      : text;
    return this.readable(t === text ? withoutName(t, config.callName('telegram')) : t).trim();
  }

  ask(text: string | null | undefined): string {
    return this.clean(text ?? '');
  }

  private message(
    cid: string,
    ts: string,
    thread: string | null,
    user: string,
    raw: string,
    files: Json[],
    mentioned: boolean,
    dm: boolean,
    bot: boolean,
  ): Message {
    return {
      channel: cid,
      ts,
      thread,
      user,
      text: this.clean(raw),
      raw_text: raw,
      files,
      mentioned,
      dm,
      bot,
      native: null,
    };
  }

  // A Telegram message -> the chat Message (also logged, with onChange); null for the bot's own, one already seen
  // (unless `force`), or one with neither words nor files.
  private async normalise(m: Json, force = false): Promise<Message | null> {
    const chat = rec(m['chat']);
    if (!m['from']) return null;
    const frm = rec(m['from']);
    const me = await this.ensureMe();
    const cid = String(chat['id']);
    const mid = String(m['message_id']);
    const uid = String(frm['id']);
    if (uid === me.id || (this.index.has(pair(cid, mid)) && !force)) return null; // the bot's own, or one we have
    const priv = chat['type'] === 'private';
    const where = priv ? null : cid; // the groups a person is seen in decide whether they are a colleague
    this.see(frm, priv ? true : null, where);
    const r = rec(m['reply_to_message']);
    if (r['from']) this.see(rec(r['from']), null, where);
    this.seeChat(chat);
    const raw = str(m['text']) || str(m['caption']);
    const files = this.filesOf(m);
    if (!raw && !files.length) return null;
    const thread = this.threadOf(m, chat);
    const mentioned = this.tagsMe(raw) || String(rec(r['from'])['id']) === me.id;
    const closes = thread && this.isTopic(cid, thread) && this.tagsMe(raw) && DONE.test(this.clean(raw));
    if (closes && !priv && this.forumTopics(cid, chat) && (config.hasAccess(uid) || this.accessIn(cid, uid))) {
      await this.closeTopic(cid, thread, mid); // "@bot done": no turn for it
      return null;
    }
    if (mentioned && !priv && this.native(cid)) {
      this.asks.set(`${cid}:${thread ?? mid}`, mid);
      cap(this.asks, this.limits.indexMax);
    }
    this.logAdd(cid, thread, {
      id: mid,
      user: uid,
      name: this.people.get(uid)?.name ?? uid,
      bot: Boolean(frm['is_bot']),
      me: false,
      text: raw,
      at: Number(m['date']) || now(),
      files,
      mentioned,
    });
    this.flush();
    this.changed(cid, thread || mid);
    return this.message(cid, mid, thread, uid, raw, files, mentioned, priv, Boolean(frm['is_bot']));
  }

  // --- guest mode ---------------------------------------------------------------------------------------------------------
  // Someone with access mentions the bot (or replies to its message) in a chat it isn't a member of: one guest_message,
  // answered once (answerGuestQuery) as an inline message the bot keeps editing. Each conversation there (a mention, and
  // later ones replying to it or to the bot's reply, or in the same forum topic) is a chat of its own here,
  // `guest_<chat>_<conversation>`, with one task and one T3 chat. Nothing goes to the owner's private chat: the query is
  // held until the task says something (guestHold), which is the reply; what it says later replaces it; no progress is
  // shown; files ride in it as rich media (staged in the owner's storage chat for a file id, see guestUpload), reactions
  // are skipped. Its reply's lifecycle is fsm.ts GUEST. Its ts are milliseconds, so they order with the bot's own posts.

  isGuest(channel: string): boolean {
    return String(channel).startsWith(GUEST_CH);
  }

  // The chat a channel is in: for a guest conversation (guest_<chat>_<conversation>) the chat the mention came from.
  private sourceChat(channel: string): string {
    return /^guest_(-?\d+)_/.exec(String(channel))?.[1] ?? String(channel);
  }

  // A guest chat that came from a private chat between two people: it stays between them, and nothing of it is copied
  // into the owner's chat with the bot.
  guestPrivate(channel: string): boolean {
    return this.isGuest(channel) && Boolean(this.guestState(String(channel))?.private);
  }

  // The conversation moved to a private thread: replies in its old thread, and mentions in its forum topic, go on in one
  // new conversation (a task and reply of their own, guestConv records it as `next`) instead of reaching the moved task.
  guestClosed(channel: string): void {
    if (!this.isGuest(channel)) return;
    const st = this.guestState(String(channel)) ?? guestReply(GuestRow.parse({ state: 'answered' }));
    if (st.state !== 'moved') this.guestSave(String(channel), { ...st, state: GUEST.to(st.state, 'moved') });
  }

  private guestTs(): string {
    this.guestLastTs = Math.max(this.guestLastTs + 1, Date.now());
    return String(this.guestLastTs);
  }

  // A guest chat's reply as stored, or null when it has none (a row that doesn't parse is logged and read as none).
  private guestState(channel: string): GuestReply | null {
    if (this.guests.has(channel)) return this.guests.get(channel) ?? null;
    let st: GuestReply | null = null;
    try {
      const raw = this.store.storeAll()[`${GUEST_STATE}${channel}`];
      if (raw !== undefined) {
        const got = GuestRow.safeParse(raw);
        if (got.success) st = guestReply(got.data);
        else log.warn('telegram: a guest reply row does not parse, starting it afresh:', channel, got.error.message);
      }
    } catch (error) {
      log.warn('telegram: guest reply not read from the store:', channel, this.scrub(error));
    }
    this.guests.set(channel, st);
    return st;
  }

  private guestSave(channel: string, st: GuestReply): void {
    this.guests.set(channel, st);
    try {
      this.store.storePut({ [`${GUEST_STATE}${channel}`]: { ...st } });
    } catch (error) {
      log.warn('telegram: guest reply not saved (kept in memory):', channel, this.scrub(error));
    }
  }

  // One change to a guest reply at a time, in the order asked.
  private guestExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const mine = this.guestChain.catch(() => undefined).then(fn);
    this.guestChain = mine.catch(() => undefined);
    return mine;
  }

  private guestWhere(m: Json): string {
    const chat = rec(m['chat']);
    let title = str(chat['title']) || str(chat['username']);
    if (!title && chat['type'] === 'private')
      title = [str(chat['first_name']), str(chat['last_name'])].filter(Boolean).join(' ') || 'a private chat';
    return title || 'a chat';
  }

  // The ask as the task reads it: the words first (the task's title comes from them), then where it came from and the
  // message it replied to.
  private guestAsk(m: Json, where: string): string {
    const lines = [
      this.clean(str(m['text']) || str(m['caption'])) || '(no words)',
      '',
      `(Asked in ${where} as a guest mention: every message you send here replaces the one reply there.)`,
    ];
    const r = rec(m['reply_to_message']);
    const quoted = str(r['text']) || str(r['caption']);
    if (quoted || Object.keys(r).length) {
      const frm = rec(r['from']);
      const who = [str(frm['first_name']), str(frm['last_name'])].filter(Boolean).join(' ') || str(frm['username']);
      lines.push(
        '',
        `Replying to ${who || 'a message'}:`,
        `> ${(this.readable(quoted) || '(no text)').replaceAll('\n', '\n> ')}`,
      );
    }
    return lines.join('\n');
  }

  // A guest reply's content, tried as rich (with `files`, already on Telegram), then rich without them, then plain HTML
  // text (a client or chat without rich messages); each step only after Telegram refused the one before it (a 400, and
  // `keep` says the refusal is none: an edit that changes nothing). `send` gives the content to the call; `textKey` is
  // the plain text's field in it.
  private async guestContent(
    body: string,
    files: readonly Json[],
    textKey: 'message_text' | 'text',
    send: (content: Json) => Promise<unknown>,
    keep: (error: unknown) => boolean = () => false,
  ): Promise<unknown> {
    const refused = (error: unknown): boolean => error instanceof TelegramError && error.code === 400 && !keep(error);
    let failure: unknown;
    try {
      return await send({ rich_message: this.rich(this.richFit(body, null), null, files) });
    } catch (error) {
      failure = error;
    }
    if (files.length && refused(failure)) {
      log.warn('telegram: guest reply refused its media, sending the text alone:', this.scrub(failure));
      try {
        return await send({ rich_message: this.rich(this.richFit(body, null), null) });
      } catch (error) {
        failure = error;
      }
    }
    if (!refused(failure)) throw failure;
    return send({
      [textKey]: fmt.toHtml(fmt.truncate(body, HTML_LIMIT)).trim() || '·',
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    });
  }

  // The one reply a guest query allows -> its inline_message_id (null when refused).
  private async guestAnswer(qid: string, text: string, files: readonly Json[] = []): Promise<string | null> {
    try {
      const r = await this.guestContent(emoji(text), files, 'message_text', (content) =>
        this.call('answerGuestQuery', {
          guest_query_id: qid,
          result: {
            type: 'article',
            id: randomUUID().replaceAll('-', '').slice(0, 32),
            title: NAME,
            input_message_content: content,
          },
        }),
      );
      return str(rec(r)['inline_message_id']) || null;
    } catch (error) {
      log.warn('telegram: guest reply refused:', this.scrub(error));
      return null;
    }
  }

  private async guestEdit(inline: string, md: string, files: readonly Json[] = []): Promise<void> {
    const modified = (error: unknown): boolean =>
      error instanceof TelegramError && error.description.includes('not modified');
    try {
      await this.guestContent(
        emoji(md),
        files,
        'text',
        (extra) => this.call('editMessageText', { inline_message_id: inline, ...extra }),
        modified,
      );
    } catch (error) {
      if (!modified(error)) log.warn('telegram: guest reply not updated:', this.scrub(error));
    }
  }

  // Show this in the reply to the latest mention: its first content answers the held query, later ones edit it.
  private async guestShow(channel: string, md: string, files: readonly Json[] = []): Promise<void> {
    await this.guestExclusive(async () => {
      const st = this.guestState(channel);
      if (st?.inline) {
        await this.guestEdit(st.inline, md || '·', files);
      } else if (st?.state === 'held' && st.qid) {
        const inline = (await this.guestAnswer(st.qid, md || '·', files)) ?? '';
        this.guestSave(channel, { ...st, state: GUEST.to(st.state, 'shown'), qid: '', inline });
      }
    });
  }

  // Nothing to say yet and the query can't wait longer: a bare "…" holds the reply until the answer replaces it.
  async guestHoldOver(channel: string, qid: string): Promise<void> {
    await this.guestExclusive(async () => {
      const st = this.guestState(channel);
      if (st?.state !== 'held' || st.qid !== qid) return; // answered already
      const inline = (await this.guestAnswer(qid, '…')) ?? '';
      this.guestSave(channel, { ...st, state: GUEST.to(st.state, 'shown'), qid: '', inline });
    });
  }

  // A message of the bot's in a guest chat's log (its files as {kind, id} for the reply to carry).
  private async guestLog(
    channel: string,
    thread: string | null,
    text: string,
    files: readonly Json[] = [],
  ): Promise<string> {
    const ts = this.guestTs();
    const me = await this.ensureMe();
    const mine = { user: me.id, name: me.name || NAME, bot: true, me: true, at: now(), files: [] };
    const [first, ...more] = files;
    this.logAdd(channel, thread, { id: ts, ...mine, text, ...(first ? { upload: true, file: first } : {}) });
    for (const f of more)
      this.logAdd(channel, thread, { id: this.guestTs(), ...mine, text: '[file]', upload: true, file: f });
    this.flush();
    return ts;
  }

  // A message to a guest chat: it replaces the reply to the latest mention.
  private async guestPost(
    channel: string,
    thread: string | null,
    md: string,
    note: string | null | undefined,
  ): Promise<string> {
    const body = md || (note ? emoji(note) : '');
    const ts = await this.guestLog(channel, thread, body);
    await this.guestShow(channel, body, this.turnFiles(channel));
    this.guestShown(channel, body);
    return ts;
  }

  // What the reply shows now, kept for a later change that carries files alone.
  private guestShown(channel: string, shown: string): void {
    const st = this.guestState(channel);
    if (st) this.guestSave(channel, { ...st, shown });
  }

  // Files for a guest chat. A guest reply can't upload (answerGuestQuery takes JSON; an inline message's edit takes a
  // file id or a URL), so each is sent silently to the owner's storage chat (guest_files_chat) for a file id and
  // deleted there at once; without one, the reply names the files instead.
  private async guestUpload(
    channel: string,
    thread: string | null,
    paths: string[],
    comment: string | null,
  ): Promise<string | null> {
    const stage = str(config.feature('telegram', 'guest_files_chat')).trim();
    if (!stage) {
      const names = paths.map((p) => basename(p)).join(', ');
      const said = comment || this.guestState(channel)?.shown || '';
      const note = `(Files can't go in a reply here: ${names}. Ask me to continue in private to get them.)`;
      return this.guestPost(channel, thread, said ? `${said}\n\n${note}` : note, null);
    }
    const refs: Json[] = [];
    const method = { photo: 'sendPhoto', video: 'sendVideo', document: 'sendDocument' } as const;
    for (const p of paths) {
      let r: Json;
      try {
        if (statSync(p).size > MAX_UPLOAD) {
          log.warn('telegram: file too big to send (50 MB limit):', basename(p));
          continue;
        }
        const kind = kindOf(p);
        r = rec(
          await this.call(
            method[kind],
            { chat_id: stage, disable_notification: true },
            { files: { [kind]: [basename(p), new Uint8Array(readFileSync(p))] }, timeout: 180 },
          ),
        );
      } catch (error) {
        log.warn('telegram: file not staged for a guest reply:', basename(p), this.scrub(error));
        continue;
      }
      const ref = fileRef(r);
      try {
        await this.call('deleteMessage', { chat_id: stage, message_id: int(idOf(r['message_id'])) });
      } catch (error) {
        log.warn('telegram: a file staged for a guest reply stayed in the storage chat:', this.scrub(error));
      }
      if (ref) refs.push(ref);
    }
    if (!refs.length && !comment) throw new Error("Telegram didn't accept the files");
    const ts = await this.guestLog(channel, thread, comment || '[files]', refs);
    const shown = comment || this.guestState(channel)?.shown || '';
    await this.guestShow(channel, shown, this.turnFiles(channel));
    this.guestShown(channel, shown);
    return ts;
  }

  // The files sent to this guest chat since its latest mention (this turn), as {kind, id}.
  private turnFiles(channel: string): Json[] {
    const since = Number(this.guestState(channel)?.ts || 0);
    const entries: Entry[] = [];
    for (const [k, list] of this.logs) if (unpair(k)[0] === channel) entries.push(...list);
    return entries
      .filter((e) => e.file && Number(e.id) > since)
      .sort((a, b) => Number(a.id) - Number(b.id))
      .map((e) => e.file as Json);
  }

  // The conversation a guest mention belongs to in its chat: an earlier one when it replies to an earlier mention or to
  // the bot's reply, or is in the same forum topic; else a new one, named after this message.
  private async guestConv(m: Json, rows: Record<string, unknown>): Promise<string> {
    const cid = idOf(rec(m['chat'])['id']);
    const fresh = `${cid}:m${idOf(m['message_id'])}`;
    // A conversation moved to private (guestClosed) goes on in the one that followed it; the first message after the
    // move starts that one.
    const open = (conv: string): string => {
      let at = conv;
      for (let hops = 0; hops < 16; hops++) {
        const st = this.guestState(guestChannel(at));
        if (st?.state !== 'moved') return at;
        if (!st.next) {
          this.guestSave(guestChannel(at), { ...st, next: fresh });
          return fresh;
        }
        at = st.next;
      }
      return fresh;
    };
    const r = rec(m['reply_to_message']);
    if (r['message_id']) {
      const hit = rec(rows[`${GUEST_MSG}${cid}:${idOf(r['message_id'])}`]);
      if (hit['conv']) return open(str(hit['conv']));
      const me = await this.ensureMe();
      const by = new Set([idOf(rec(r['from'])['id']), idOf(rec(r['via_bot'])['id'])]);
      const last = rec(rows[`${GUEST_LAST}${cid}`]);
      if (by.has(me.id) && last['conv']) return open(str(last['conv']));
    }
    if (m['is_topic_message'] && m['message_thread_id']) return open(`${cid}:t${idOf(m['message_thread_id'])}`);
    return fresh;
  }

  private onGuest(m: Json): Job | null {
    const frm = rec(m['from']);
    const qid = str(m['guest_query_id']);
    const chat = rec(m['chat']);
    const r = rec(m['reply_to_message']);
    log.info(
      `telegram: guest mention from ${idOf(frm['id'])} in a ${str(chat['type'])} chat`,
      m['is_topic_message'] ? `topic ${idOf(m['message_thread_id'])}` : '',
      r['message_id'] ? `replying to ${idOf(r['message_id'])}` : '',
      qid ? '' : '(no query id)',
    );
    if (!qid || !m['from'] || frm['is_bot']) return null;
    const uid = idOf(frm['id']);
    if (!config.hasAccess(uid)) {
      log.info('telegram: guest mention ignored: no access');
      return null; // a stranger's mention gets no answer at all
    }
    return async () => {
      const where = this.guestWhere(m);
      const files = [...this.filesOf(m), ...this.filesOf(r)];
      const cid = idOf(chat['id']);
      const rows = this.store.storeAll();
      const conv = await this.guestConv(m, rows);
      const channel = guestChannel(conv);
      const known = rec(rows[`${GUEST_CONV}${conv}`]);
      const first = known['first'] ? str(known['first']) : null;
      const before = this.guestState(channel);
      if (first && before && GUEST.is(before.state, 'held', 'shown')) {
        // the turn it waited on now answers the newest mention
        if (before.inline) await this.guestEdit(before.inline, 'Continued below.');
        else if (before.qid) await this.guestAnswer(before.qid, 'Continued below.');
      }
      const text = this.guestAsk(m, where);
      this.see(frm);
      const ts = this.guestTs();
      const at = now();
      this.logAdd(channel, first, {
        id: ts,
        user: uid,
        name: this.people.get(uid)?.name ?? uid,
        bot: false,
        me: false,
        text,
        at,
        files,
        mentioned: true,
      });
      this.flush();
      this.guestSave(channel, {
        state: before && before.state !== 'moved' ? GUEST.to(before.state, 'held') : GUEST.first('held'),
        qid,
        inline: '',
        where,
        at,
        ts, // the mention's id: ids only grow, so later entries are this turn's
        shown: '',
        private: chat['type'] === 'private', // someone's private chat with another person
        next: '',
      });
      if (this.guestHold >= 0) {
        const t = setTimeout(() => {
          this.timers.delete(t);
          later('telegram guest hold', () => this.guestHoldOver(channel, qid));
        }, this.guestHold * 1000);
        this.timers.add(t);
      }
      this.store.storePut({
        [`${GUEST_CONV}${conv}`]: { first: first ?? ts, at },
        [`${GUEST_MSG}${cid}:${idOf(m['message_id'])}`]: { conv, at },
        [`${GUEST_LAST}${cid}`]: { conv, at },
      });
      log.info('telegram: guest mention', first ? 'continues' : 'starts', channel);
      await this.deliver(this.message(channel, ts, first, uid, text, files, true, false, false));
    };
  }

  // A guest chat's turn is over: the reply shows the answer (or how it ended) and the files sent this turn.
  async turnEnded(channel: string, _ts: string, md: string, outcome: string): Promise<void> {
    if (!this.isGuest(channel)) return;
    const cid = String(channel);
    const said = md.trim();
    const text =
      ['answered', 'nothing_to_do', 'silent', 'asked'].includes(outcome) && said
        ? md
        : (GUEST_ENDS[outcome] ?? 'Done.') + (outcome === 'failed' && said ? `\n\n${md}` : '');
    await this.guestShow(cid, text, this.turnFiles(cid));
    const st = this.guestState(cid);
    if (st && GUEST.can(st.state, 'answered')) this.guestSave(cid, { ...st, state: GUEST.to(st.state, 'answered') });
    this.guestPrune();
  }

  private guestPrune(): void {
    try {
      const old = Object.entries(this.store.storeAll())
        .filter(([k, v]) => k.startsWith(GUEST_PREFIX) && now() - Number(rec(v)['at'] ?? 0) > GUEST_KEEP)
        .map(([k]) => k);
      if (old.length) this.store.storeDelete(old);
      for (const k of old) if (k.startsWith(GUEST_STATE)) this.guests.delete(k.slice(GUEST_STATE.length));
    } catch (error) {
      log.warn('telegram: old guest rows not pruned:', this.scrub(error));
    }
  }

  // --- buttons --------------------------------------------------------------------------------------------------------

  // callback_data (max 64 bytes): 'action|value', or '#id' for a stored (action, value) when it doesn't fit.
  data(action: string, value: unknown): string {
    const val = idOf(value);
    const raw = `${action}|${val}`;
    if (Buffer.byteLength(raw) <= 64 && !raw.startsWith('#')) return raw;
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

  keyboard(buttons: readonly Button[] | null | undefined): Json[][] | null {
    if (!buttons?.length) return null;
    const items: Json[] = buttons.map(([action, label, value, style]) => ({
      text: head(emoji(label).trim() || '·', 60),
      callback_data: this.data(action, value),
      ...(style === 'primary' || style === 'danger' ? { style } : {}),
    }));
    const longest = Math.max(...items.map((b) => Array.from(str(b['text'])).length));
    const width = longest <= 10 ? 3 : longest <= 18 ? 2 : 1;
    const rows: Json[][] = [];
    for (let i = 0; i < items.length; i += width) rows.push(items.slice(i, i + width));
    return rows;
  }

  private async ingestCallback(cq: Json): Promise<Job | null> {
    const cbid = String(cq['id']);
    if (this.cbs.includes(cbid)) return null; // redelivered: the offset was not saved before a restart
    this.cbs.push(cbid);
    this.cbs.splice(0, Math.max(0, this.cbs.length - this.limits.callbacksMax));
    this.dirty.add('meta');
    this.see(rec(cq['from']));
    const decoded = this.decode(str(cq['data']));
    try {
      // acknowledge at once so the button stops spinning; never sleep on flood control here
      const ack: Json = decoded ? {} : { text: 'This button has expired.' };
      await this.call('answerCallbackQuery', { callback_query_id: cq['id'], ...ack }, { wait: false });
    } catch (error) {
      if (!(error instanceof TelegramError)) throw error;
      log.warn('telegram: could not answer the button press:', error.message);
    }
    if (!decoded) return null;
    const msg = rec(cq['message']);
    const chat = rec(msg['chat']);
    const cid = idOf(chat['id']);
    const ts = idOf(msg['message_id']);
    const tid = msg['message_thread_id'] ? idOf(msg['message_thread_id']) : '';
    if (tid && (chat['type'] === 'private' || msg['is_topic_message'])) this.setKind(cid, tid, 'topic');
    const action: Action = {
      action: decoded[0],
      value: decoded[1],
      user: String(rec(cq['from'])['id']),
      channel: cid,
      ts,
      thread: this.index.get(pair(cid, ts)) || tid || null,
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
      log.warn('telegram: no handler for button', action.action);
    };
  }

  // --- people and places ----------------------------------------------------------------------------------------------

  botUser(): string {
    return this.me?.id ?? '';
  }

  name(uid: string): string {
    return this.people.get(String(uid))?.name || String(uid);
  }

  avatar(): string {
    return ''; // getFile URLs contain the bot token
  }

  mention(uid: string): string {
    return `[${fmt.escapeMd(this.name(uid))}](tg://user?id=${uid})`;
  }

  // [user id, ''] for a name, @username, tg://user link or id; [null, why] when no one or several match.
  findUser(text: string): [string | null, string] {
    const t = (text || '').trim();
    const m = /tg:\/\/user\?id=(\d+)/.exec(t) ?? /^<?@?(\d{4,})>?$/.exec(t);
    if (m?.[1]) return [m[1], ''];
    const want = t.replace(/^@+/, '').toLowerCase();
    const people = this.colleagueRows();
    let hits = people.filter((p) => want === p.name.toLowerCase() || want === p.username.toLowerCase());
    if (!hits.length)
      hits = people.filter(
        (p) => want && (p.name.toLowerCase().includes(want) || p.username.toLowerCase().includes(want)),
      );
    if (hits.length === 1) return [String(hits[0]?.id), ''];
    if (!hits.length)
      return [null, `Nobody on Telegram is called "${t}" (people show up once they write in a group I was added to).`];
    const some = hits
      .slice(0, 5)
      .map((p) => p.name)
      .join(', ');
    return [null, `"${t}" matches ${hits.length} people (${some}); be more specific.`];
  }

  // People the owner may mean: those seen in a group the owner added the bot to (so they share it with the owner), or
  // who were given access. Not everyone who ever wrote to a bot that anyone can find.
  private colleagueRows(): PersonRow[] {
    const given = new Set(config.accessList().map(String));
    const owner = ownerIn('telegram');
    return [...this.people.values()].filter(
      (p) => !p.bot && p.id !== owner && (given.has(p.id) || p.groups.some((g) => Boolean(this.chats.get(g)?.trusted))),
    );
  }

  colleagues(): Person[] {
    return this.colleagueRows()
      .map((p) => ({ id: p.id, name: p.username ? `${p.name} (@${p.username})` : p.name, avatar: '' }))
      .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  }

  dmOwner(): string {
    return ownerIn('telegram');
  }

  // The person's private chat (its id is their user id). Throws when they haven't started the bot: Telegram bots can't
  // message people first.
  async openDm(uid: string): Promise<string> {
    const id = String(uid);
    if (id === ownerIn('telegram') || this.people.get(id)?.dm) return id;
    try {
      await this.call('getChat', { chat_id: int(id) });
    } catch {
      throw new Error(`${this.name(id)} hasn't started the bot in Telegram yet, so it can't message them`);
    }
    return id;
  }

  // Is `user` an admin (or the creator) of the group `channel`. The owner always is; a private chat has no admins but
  // its person; everyone in a team group (config.FEATURES team_groups) counts as one. When Telegram can't say: false,
  // the safer guard.
  async isAdmin(channel: string, user: string): Promise<boolean> {
    const cid = this.sourceChat(channel);
    if (user === ownerIn('telegram') || this.isDm(cid) || this.guestPrivate(cid)) return true;
    const team = str(config.feature('telegram', 'team_groups'))
      .split(',')
      .map((g) => g.trim());
    if (team.includes(cid)) return true;
    let got = this.admins.get(cid);
    if (!got || now() - got[0] >= this.adminsTtl) {
      try {
        got = [
          now(),
          new Set(
            arr(await this.call('getChatAdministrators', { chat_id: int(cid) })).map((m) => idOf(rec(m['user'])['id'])),
          ),
        ];
      } catch (error) {
        log.warn('telegram: no admin list for', cid, this.scrub(error).slice(0, 80));
        return false;
      }
      this.admins.set(cid, got);
    }
    return got[1].has(String(user));
  }

  isDm(channel: string): boolean {
    return Boolean(channel) && !String(channel).startsWith('-') && !this.isGuest(channel);
  }

  channels(): Channel[] {
    return [...this.chats.values()]
      .filter((c) => c.trusted)
      .map((c) => ({ id: c.id, name: c.name, member: c.member }))
      .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  }

  // Read again whether the bot is still in each group it was added to (kicks aren't always reported).
  async forgetChannels(): Promise<void> {
    await guarded('telegram channels', () => this.refreshChannels());
  }

  async refreshChannels(): Promise<void> {
    for (const [cid, c] of this.chats) {
      if (!c.trusted) continue;
      try {
        const member = rec(await this.call('getChatMember', { chat_id: int(cid), user_id: int(this.botUser()) }));
        this.seeChat(
          { id: cid, title: c.name, type: c.type, username: c.username, is_forum: c.forum },
          MEMBER.includes(str(member['status'])),
        );
      } catch {
        // unknown: keep what was known
      }
    }
  }

  // What is known of a group; one not seen yet is looked up in the background (a group the owner never added stays
  // untrusted either way).
  private chatInfo(channel: string): ChatRow | undefined {
    const cid = String(channel);
    if (!this.chats.has(cid) && !this.isDm(cid) && !this.looking.has(cid)) {
      this.looking.add(cid);
      later('telegram chat', async () => {
        try {
          const chat = rec(await this.call('getChat', { chat_id: int(cid) }));
          const member = rec(await this.call('getChatMember', { chat_id: int(cid), user_id: int(this.botUser()) }));
          this.seeChat(chat, MEMBER.includes(str(member['status'])));
        } catch (error) {
          log.warn('telegram chat unavailable:', this.scrub(error).slice(0, 80));
        } finally {
          this.looking.delete(cid);
        }
      });
    }
    return this.chats.get(cid);
  }

  channelName(channel: string): string {
    if (this.isGuest(channel)) return this.guestState(String(channel))?.where ?? '';
    if (this.isDm(channel)) return '';
    return this.chatInfo(channel)?.name ?? '';
  }

  channelRef(channel: string): string {
    return `#${this.channelName(channel) || channel}`;
  }

  via(): string {
    return '';
  }

  botIn(channel: string): boolean {
    if (this.isGuest(channel)) return true; // it answers there as a guest
    if (this.isDm(channel)) return channel === ownerIn('telegram') || Boolean(this.people.get(channel)?.dm);
    const info = this.chatInfo(channel);
    return Boolean(info?.member && info.trusted);
  }

  // A t.me link built from what we know, with no API call; '' when there is none.
  link(channel: string, ts: string): string {
    const cid = String(channel || '');
    const id = String(ts || '');
    const user = this.me?.username;
    if (!cid || !id || !user || this.isGuest(cid)) return '';
    if (this.isDm(cid)) {
      const thread = this.index.get(pair(cid, id)) ?? (this.kinds.get(`${cid}:${id}`) === 'topic' ? id : '');
      return thread && this.kinds.get(`${cid}:${thread}`) === 'topic' ? `https://t.me/${user}/${thread}` : '';
    }
    const chat = this.chats.get(cid);
    const thread = this.index.get(pair(cid, id)) ?? '';
    const topic = thread && this.kinds.get(`${cid}:${thread}`) === 'topic' && thread !== id ? thread : '';
    const tail = topic ? `${topic}/${id}` : id;
    if (chat?.username) return `https://t.me/${chat.username}/${tail}`;
    if (cid.startsWith('-100')) return `https://t.me/c/${cid.slice(4)}/${tail}`;
    return '';
  }

  permalink(channel: string, ts: string): string {
    return this.link(channel, ts); // built from what the bot knows: no call needed
  }

  // Telegram text is plain; user links ([Name](tg://user?id=N)) become @Name.
  readable(text: string | null | undefined): string {
    return (text ?? '').replace(
      /\[([^\]]*)\]\(tg:\/\/user\?id=(\d+)\)/g,
      (_m, label: string, id: string) => `@${label || this.name(id)}`,
    );
  }

  // --- threads --------------------------------------------------------------------------------------------------------

  // A new topic in the private chat or the group, or null.
  private async createTopic(channel: string, title: string): Promise<string | null> {
    const topic = head(emoji(title || '').trim() || 'Chat', 128);
    let thread: string;
    try {
      const r = rec(await this.call('createForumTopic', { chat_id: int(channel), name: topic }));
      if (r['message_thread_id'] === undefined) throw new Error("createForumTopic gave no 'message_thread_id'");
      thread = idOf(r['message_thread_id']);
    } catch (error) {
      log.warn('telegram: could not create a topic, using a reply chain instead:', this.scrub(error));
      return null;
    }
    this.setKind(String(channel), thread, 'topic');
    return thread;
  }

  // The topic of a task takes its T3 chat's new title (a reply chain has no name).
  async renameThread(channel: string, thread: string, title: string): Promise<void> {
    const cid = String(channel);
    if (!this.isTopic(cid, String(thread)) || !(this.isDm(cid) || this.forumTopics(cid))) return;
    try {
      await this.call('editForumTopic', {
        chat_id: int(cid),
        message_thread_id: int(thread),
        name: head(emoji(title).trim() || 'Chat', 128),
      });
    } catch (error) {
      if (!/not modified/i.test(String(error))) log.warn('telegram: could not rename a topic:', this.scrub(error));
    }
  }

  // "@bot done": the topic is closed, and the message gets a 👍.
  private async closeTopic(cid: string, thread: string, mid: string): Promise<void> {
    try {
      await this.call(
        'closeForumTopic',
        { chat_id: this.chatId(cid), message_thread_id: int(thread) },
        { wait: false },
      );
    } catch (error) {
      log.warn('telegram: could not close the topic:', this.scrub(error));
      return;
    }
    await this.react(cid, mid, '+1');
  }

  // Answer an ask in General with a link to its new topic; a reply to that link continues the topic.
  private async point(cid: string, ts: string, thread: string, title: string): Promise<void> {
    const url = `https://t.me/c/${cid.replace(/^-100/, '')}/${thread}`;
    const pid = await this.post(cid, ts, `🧵 ${title}: ${url}`, { md: `🧵 [${fmt.safeMd(title)}](${url})` });
    if (pid) this.indexAdd(cid, pid, thread);
  }

  async threadFor(channel: string, ts: string, title: string): Promise<string> {
    const cid = String(channel);
    const id = String(ts);
    const existing = this.index.get(pair(cid, id));
    if (existing && this.kinds.get(`${cid}:${existing}`) === 'topic') return existing; // inside a topic already
    if (this.kinds.get(`${cid}:${id}`) === 'topic') return id;
    const group = this.forumTopics(cid);
    if (group || (this.isDm(cid) && (await this.topicsOn()))) {
      const thread = await this.createTopic(cid, title);
      if (thread) {
        this.origin.set(`${cid}:${thread}`, id);
        cap(this.origin, this.limits.originsMax);
        this.dirty.add('meta');
        this.flush();
        if (group) await this.point(cid, id, thread, title);
        return thread;
      }
    }
    this.setKind(cid, id, 'reply');
    return id;
  }

  async startThread(
    channel: string,
    title: string,
    text: string,
    opts: Omit<PostOptions, 'broadcast' | 'noteBelow' | 'previews'> = {},
  ): Promise<[string | null, string | null]> {
    const cid = String(channel);
    let thread = this.isDm(cid) && (await this.topicsOn()) ? await this.createTopic(cid, title) : null;
    const ts = await this.post(cid, thread, text, opts);
    if (ts === null) return [null, null];
    if (thread === null) {
      this.setKind(cid, ts, 'reply');
      thread = ts;
    } else {
      // callers hold `thread` where Slack's is also the head message: edits of it must find the real one
      this.heads.set(`${cid}:${thread}`, ts);
      cap(this.heads, this.limits.headsMax);
      this.dirty.add('meta');
    }
    return [thread, ts];
  }

  // The message to edit for `ts`: a topic startThread opened stands for the head message posted in it.
  private headOf(channel: string, ts: string): string {
    return this.heads.get(`${channel}:${ts}`) ?? String(ts);
  }

  private chatId(channel: string): number | string {
    return /^-?\d+$/.test(String(channel)) ? Number(channel) : String(channel);
  }

  // Only an id that came from message_thread_id or createForumTopic is a topic; any other message id (the /start
  // greeting, a reply-chain root) must be replied to, since message_thread_id=<message id> is not a thread.
  isTopic(cid: string, thread: string): boolean {
    return this.kinds.get(`${cid}:${thread}`) === 'topic';
  }

  private route(channel: string, thread: string | null): Route {
    const p: Route = { chat_id: this.chatId(channel) };
    if (thread) {
      const ask = this.native(channel) ? this.asks.get(`${channel}:${thread}`) : undefined; // the question it answers
      if (this.isTopic(String(channel), String(thread))) p['message_thread_id'] = int(thread);
      else if (!ask) p['reply_parameters'] = { message_id: int(thread), allow_sending_without_reply: true };
      if (ask) p['reply_parameters'] = { message_id: int(ask), allow_sending_without_reply: true };
    }
    return p;
  }

  // --- sending --------------------------------------------------------------------------------------------------------

  // The rich_message for untrusted Markdown: `<` and `&` become entities (the footer is built from escaped HTML).
  private rich(
    body: string,
    note: string | null | undefined,
    files: readonly Json[] = [],
  ): Json & { markdown: string } {
    const safe = fmt.safeMd(body);
    const [media, blocks] = mediaBlocks(files); // files already on Telegram follow the text
    const markdown = [safe, blocks, note ? fmt.footer(note) : ''].filter(Boolean).join('\n\n');
    return { markdown, ...(media.length ? { media } : {}) };
  }

  // Pieces of Markdown whose escaped form (plus the footer) fits a rich message.
  private richSplit(text: string, note: string | null | undefined): string[] {
    let limit = RICH_LIMIT;
    for (;;) {
      const chunks = split(text, limit);
      if (limit < 500 || chunks.every((c) => this.rich(c, note).markdown.length <= RICH_MAX)) return chunks;
      limit = Math.floor((limit * 3) / 4);
    }
  }

  // One piece cut so that its escaped form (plus the footer) fits.
  private richFit(text: string, note: string | null | undefined): string {
    let limit = RICH_LIMIT;
    for (;;) {
      const cut = fmt.truncate(text, limit);
      if (limit < 500 || this.rich(cut, note).markdown.length <= RICH_MAX) return cut;
      limit = Math.floor((limit * 3) / 4);
    }
  }

  private sent(route: Route, mid: unknown, text: string, upload = false): void {
    const cid = String(route.chat_id);
    const thread = idOf(route['message_thread_id'] ?? rec(route['reply_parameters'])['message_id']);
    this.logAdd(cid, thread, {
      id: String(mid),
      user: this.me?.id ?? '',
      name: this.me?.name || NAME,
      bot: true,
      me: true,
      text,
      at: now(),
      files: [],
      ...(upload ? { upload: true } : {}),
    });
    this.flush();
  }

  // One chunk -> ids of the messages sent (a rich message, else HTML, else plain text).
  private async sendOne(
    route: Route,
    chunk: string,
    note: string | null,
    rich: boolean,
    extra: Json,
    previews: boolean,
  ): Promise<string[]> {
    if (!rich) {
      const r = rec(
        await this.call('sendMessage', {
          text: chunk,
          link_preview_options: { is_disabled: !previews },
          ...route,
          ...extra,
        }),
      );
      this.sent(route, r['message_id'], chunk);
      return [String(r['message_id'])];
    }
    try {
      const r = rec(await this.call('sendRichMessage', { rich_message: this.rich(chunk, note), ...route, ...extra }));
      this.sent(route, r['message_id'], chunk || note || '');
      return [String(r['message_id'])];
    } catch (error) {
      if (!(error instanceof TelegramError) || ![400, 404].includes(error.code) || NO_FALLBACK.test(error.description))
        throw error;
      log.warn('telegram: rich message refused, sending HTML instead:', error.message);
    }
    const ids: string[] = [];
    const pieces = split(chunk, HTML_LIMIT);
    if (!pieces.length) pieces.push('');
    for (const [i, piece] of pieces.entries()) {
      const last = i === pieces.length - 1;
      const body = fmt.toHtml(piece) + (note && last ? `\n\n<i>${fmt.inlineHtml(emoji(note))}</i>` : '');
      const r = rec(
        await this.call('sendMessage', {
          text: body.trim() || '·',
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: !previews },
          ...route,
          ...(last ? extra : {}),
        }),
      );
      this.sent(route, r['message_id'], piece || note || '');
      ids.push(String(r['message_id']));
    }
    return ids;
  }

  // Native mode (config.FEATURES native): in groups it behaves like a member, with no footers or helper lines.
  private native(channel: string): boolean {
    return !this.isDm(channel) && config.feature('telegram', 'native') === true;
  }

  // md with the first use of each group member's name made a mention, as a teammate would write it (names in code and
  // links stay as written).
  private mentions(cid: string, md: string): string {
    const people = new Map<string, string>();
    for (const p of this.people.values()) {
      // rich messages drop tg://user links, so a name with a @username becomes that
      if (p.groups.includes(cid) && !p.bot) people.set(p.name, p.username ? `@${p.username}` : this.mention(p.id));
    }
    const names = [...people.keys()].filter((n) => n.length >= 3).sort((a, b) => b.length - a.length);
    if (!names.length) return md;
    const said = new Set<string>();
    const alts = names.map(escapeRe).join('|');
    const re = new RegExp(
      `\`\`\`[\\s\\S]*?\`\`\`|\`[^\`\\n]*\`|\\[[^\\]\\n]*\\]\\([^)\\n]*\\)|(?<!\\w)(${alts})(?!\\w)`,
      'g',
    );
    return md.replace(re, (all, name: string | undefined) => {
      if (name === undefined || said.has(name)) return all;
      said.add(name);
      return people.get(name) ?? all;
    });
  }

  private async send(
    channel: string,
    thread: string | null,
    text: string,
    opts: { md?: string | null | undefined; note?: string | null | undefined; kb: Json[][] | null; previews?: boolean },
  ): Promise<string[]> {
    let md = opts.md;
    let note = opts.note ?? null;
    if (!(md || note) && MENTION_LINK.test(text)) md = text; // a mention in the fallback text is Markdown
    if (this.isGuest(channel)) {
      this.failedWhy = '';
      return [await this.guestPost(String(channel), thread, emoji(md || text || ''), note)];
    }
    if (this.native(channel)) {
      note = null; // a member's message has no grey footer, and mentions people by name
      md = md ? this.mentions(String(channel), md) : md;
    }
    const rich = Boolean(md || note);
    if (!(rich || text)) return [];
    const ids: string[] = [];
    this.failedWhy = '';
    try {
      await this.ensureMe();
      const route = this.route(channel, thread);
      const chunks = rich ? this.richSplit(emoji(md ?? ''), note) : split(emoji(text), PLAIN_LIMIT);
      for (const [i, chunk] of chunks.entries()) {
        const last = i === chunks.length - 1;
        const extra = opts.kb && last ? { reply_markup: { inline_keyboard: opts.kb } } : {};
        ids.push(...(await this.sendOne(route, chunk, last ? note : null, rich, extra, opts.previews ?? false)));
      }
    } catch (error) {
      log.warn('telegram send failed:', this.scrub(error));
      this.failedWhy = this.scrub(error);
    }
    return ids;
  }

  // Telegram's own reason the last send failed ('' if it didn't).
  lastError(): string {
    return this.failedWhy;
  }

  // The ts of the message (of the last one holding the buttons, if a long text was split), or null. noteBelow and
  // broadcast mean nothing here.
  async post(channel: string, thread: string | null, text: string, opts: PostOptions = {}): Promise<string | null> {
    const kb = this.keyboard(opts.buttons);
    const ids = await this.send(channel, thread, text, {
      md: opts.md,
      note: opts.note,
      kb,
      previews: opts.previews ?? false,
    });
    if (!ids.length) return null;
    const ts = (kb ? ids.at(-1) : ids[0]) ?? null;
    this.changed(String(channel), thread || ts);
    return ts;
  }

  // Edit a text message (rich when md or a note is given). Throws TelegramError; an unchanged text is not an error.
  private async edit(
    channel: string,
    ts: string,
    text: string,
    opts: { md?: string | null | undefined; note?: string | null | undefined; kb?: Json[][] | null } = {},
  ): Promise<void> {
    const cid = String(channel);
    const note = opts.note ?? null;
    const base: Json = {
      chat_id: this.chatId(channel),
      message_id: int(ts),
      reply_markup: { inline_keyboard: opts.kb ?? [] },
    };
    const rich = Boolean(opts.md || note);
    const body = rich ? emoji(opts.md ?? '') : emoji(text || '');
    try {
      if (rich) {
        try {
          await this.call('editMessageText', { rich_message: this.rich(this.richFit(body, note), note), ...base });
        } catch (error) {
          if (
            !(error instanceof TelegramError) ||
            error.code !== 400 ||
            NO_FALLBACK.test(error.description) ||
            error.description.includes('not modified')
          )
            throw error;
          log.warn('telegram: rich edit refused, editing as HTML instead:', error.message);
          let html = fmt.toHtml(fmt.truncate(body, HTML_LIMIT));
          if (note) html += `\n\n<i>${fmt.inlineHtml(emoji(note))}</i>`;
          await this.call('editMessageText', { text: html, parse_mode: 'HTML', ...base });
        }
      } else {
        await this.call('editMessageText', { text: fmt.truncate(body, PLAIN_LIMIT) || '·', ...base });
      }
    } catch (error) {
      if (error instanceof TelegramError && error.description.includes('not modified')) return;
      throw error;
    }
    this.logText(cid, ts, body || note || '');
  }

  private logText(cid: string, ts: string, text: string): void {
    const th = this.index.get(pair(cid, String(ts)));
    if (th === undefined) return;
    for (const e of this.logs.get(pair(cid, th)) ?? []) {
      if (e.id === String(ts)) {
        e.text = text.slice(0, this.limits.logText);
        this.dirty.add(`log ${pair(cid, th)}`);
      }
    }
  }

  async update(
    channel: string,
    ts: string,
    text: string,
    opts: Omit<PostOptions, 'broadcast' | 'noteBelow' | 'previews'> = {},
  ): Promise<boolean> {
    this.failedWhy = '';
    if (this.isGuest(channel)) {
      if (!this.guestLines.has(ts)) {
        const body = emoji(opts.md || text || '');
        await this.guestShow(String(channel), body, this.turnFiles(String(channel)));
        this.logText(String(channel), String(ts), body);
      } // progress is not shown in a guest reply: only what the task says
      return true;
    }
    if (this.isLive(ts)) return this.liveUpdate(channel, ts, opts.note || text);
    try {
      let md = opts.md;
      if (!(md || opts.note) && MENTION_LINK.test(text)) md = text;
      await this.edit(channel, this.headOf(channel, ts), text, {
        md,
        note: opts.note,
        kb: this.keyboard(opts.buttons),
      });
    } catch (error) {
      log.warn('telegram edit failed:', this.scrub(error));
      this.failedWhy = this.scrub(error);
      return false;
    }
    this.changed(String(channel), this.index.get(pair(String(channel), String(ts))) || ts);
    return true;
  }

  async endLine(channel: string, ts: string, text: string, note: string): Promise<void> {
    if (this.isGuest(channel)) {
      this.guestLines.delete(ts);
      return;
    }
    if (this.isLive(ts)) {
      this.live.delete(ts); // a sent message ends a draft or typing status on its own
      return;
    }
    await this.update(channel, ts, text, { note });
  }

  // --- a thinking line as the app's own status -------------------------------------------------------------------------

  isLive(ts: string | null | undefined): boolean {
    return String(ts ?? '').startsWith(LIVE);
  }

  // The task (if any) that still shows a status line, by its ts: wired once by the companion (wiring.ts).
  watchLines(showing: (ts: string) => { thread: string | null } | null): void {
    this.lineOf = showing;
  }

  // The step to show: '' for a bare "thinking…" (Telegram shows its own Thinking… placeholder).
  private liveText(line: string): string {
    const text = line.replace(/:[a-z0-9_+-]+:\s*/g, '').trim();
    return text.replace(/[.…]+$/, '').toLowerCase() === 'thinking' ? '' : text;
  }

  private async liveSend(entry: Live, at = now()): Promise<void> {
    const where = 'message_thread_id' in entry.route ? { message_thread_id: entry.route['message_thread_id'] } : {};
    try {
      if (entry.dm) {
        await this.call('sendMessageDraft', {
          chat_id: entry.route.chat_id,
          draft_id: entry.draftId,
          text: entry.text,
          ...where,
        });
      } else {
        await this.call('sendChatAction', { chat_id: entry.route.chat_id, action: 'typing', ...where });
      }
    } catch (error) {
      log.warn('telegram: status not shown:', this.scrub(error));
    }
    entry.sent = at;
  }

  private async liveStart(channel: string, thread: string | null, line: string, ts?: string): Promise<string> {
    const id = ts ?? `${LIVE}${++this.liveIds}`;
    const n = id.slice(LIVE.length);
    const entry: Live = {
      route: this.route(channel, thread),
      thread,
      dm: this.isDm(channel),
      draftId: /^\d+$/.test(n) ? Number(n) : ++this.liveIds,
      text: this.liveText(line),
      sent: 0,
    };
    this.live.set(id, entry);
    if (!this.stopped) {
      this.liveLoop ??= setInterval(() => void this.liveTick(), 1000);
      this.liveLoop.unref();
    }
    await this.liveSend(entry);
    return id;
  }

  // Nothing is live (or the transport stopped): the keep-alive loop stops until a status starts again.
  private liveIdle(): void {
    if (this.liveLoop) clearInterval(this.liveLoop);
    this.liveLoop = null;
  }

  private async liveUpdate(channel: string, ts: string, line: string): Promise<boolean> {
    const entry = this.live.get(ts);
    if (!entry) {
      // after a restart, or once a note stopped it: show it again in its task's thread
      await this.liveStart(channel, this.lineOf(ts)?.thread ?? null, line, ts);
    } else if (line.startsWith(THINKING)) {
      entry.text = this.liveText(line);
      await this.liveSend(entry);
    } else {
      // not a thinking step (paused, retrying): said once as a message, and the status stops
      this.live.delete(ts);
      await this.post(channel, entry.thread, line.replace(/:[a-z0-9_+-]+:\s*/g, ''), { note: line });
    }
    return true;
  }

  // Keep each status showing while a task still shows it: a line dropped without endLine must not type forever.
  async liveTick(at = now()): Promise<void> {
    for (const [ts, entry] of this.live) {
      if (at - entry.sent < (entry.dm ? DRAFT_EVERY : TYPING_EVERY)) continue;
      if (this.lineOf(ts)) await this.liveSend(entry, at);
      else this.live.delete(ts);
    }
    if (!this.live.size) this.liveIdle();
  }

  async noteOnly(channel: string, thread: string | null, line: string): Promise<string | null> {
    if (this.isGuest(channel)) {
      // progress is not shown in a guest reply: the line only has a ts for the task to hold
      const ts = `guestline:${++this.liveIds}`;
      this.guestLines.set(ts, String(channel));
      return ts;
    }
    if (line.startsWith(THINKING)) return this.liveStart(channel, thread, line);
    if (this.native(channel) && line.startsWith(':jigsaw:')) return null; // helpers are the agent's business
    return this.post(channel, thread, line.replace(/:[a-z0-9_+-]+:\s*/g, ''), { note: line });
  }

  // The turn this message started is over: 👀 becomes 👍 (a bot has one reaction per message).
  async reactDone(channel: string, ts: string): Promise<void> {
    await this.react(channel, ts, 'white_check_mark');
  }

  async react(channel: string, ts: string, name: string, remove = false): Promise<void> {
    const sign = REACTIONS[String(name).replace(/^:+|:+$/g, '')];
    if (!sign || this.isGuest(channel)) return;
    try {
      await this.call('setMessageReaction', {
        chat_id: this.chatId(channel),
        message_id: int(ts),
        reaction: remove ? [] : [{ type: 'emoji', emoji: sign }],
      });
    } catch {
      // a reaction is a courtesy
    }
  }

  // Delete one of the bot's own messages; false when Telegram refuses it (it allows deleting for 48 hours).
  async delete(channel: string, ts: string): Promise<boolean> {
    if (this.isGuest(channel)) return this.guestLines.delete(ts); // a reply to a guest mention can't be taken back
    if (this.isLive(ts)) {
      this.live.delete(ts); // a status is no message
      return true;
    }
    try {
      await this.call('deleteMessage', { chat_id: this.chatId(channel), message_id: int(ts) });
      return true;
    } catch (error) {
      log.warn('not deleted:', channel, ts, this.scrub(error).slice(0, 120));
      return false;
    }
  }

  // Markdown -> caption params (HTML), or null when it is too long for a caption (1024 characters).
  private caption(comment: string | null): Json | null {
    if (!comment) return null;
    const html = fmt.toHtml(emoji(comment)).trim();
    return html.length <= CAPTION_LIMIT ? { caption: html, parse_mode: 'HTML' } : null;
  }

  // Send files (an album when there are several; photos and videos may mix), `caption` on the first; a photo or video
  // Telegram refuses goes out as a document. The message ids.
  private async sendFiles(route: Route, batch: [string, Uint8Array][], caption: Json | null): Promise<string[]> {
    const method = { photo: 'sendPhoto', video: 'sendVideo', document: 'sendDocument' } as const;
    const cap = caption ?? {};
    if (batch.length > 1) {
      const media = batch.map(([p], i) => ({ type: kindOf(p), media: `attach://f${i}`, ...(i === 0 ? cap : {}) }));
      try {
        const res = arr(
          await this.call(
            'sendMediaGroup',
            { media, ...route },
            {
              files: Object.fromEntries(batch.map(([p, d], i) => [`f${i}`, [basename(p), d] as const])),
              timeout: 180,
            },
          ),
        );
        res.forEach((m, i) => {
          const p = batch[i]?.[0];
          if (p !== undefined) this.sent(route, m['message_id'], `[file: ${basename(p)}]`, true);
        });
        return res.map((m) => String(m['message_id']));
      } catch (error) {
        if (!(error instanceof TelegramError)) throw error;
        log.warn('telegram: album failed, sending the files one by one:', error.message);
      }
    }
    const ids: string[] = [];
    for (const [path, data] of batch) {
      const kind = kindOf(path);
      const extra = ids.length ? {} : cap;
      let r: Json;
      try {
        r = rec(
          await this.call(
            method[kind],
            { ...route, ...extra },
            { files: { [kind]: [basename(path), data] }, timeout: 180 },
          ),
        );
      } catch (error) {
        if (!(error instanceof TelegramError)) throw error;
        if (kind === 'document') {
          log.warn('telegram: file not sent:', basename(path), error.message);
          continue;
        }
        try {
          r = rec(
            await this.call(
              'sendDocument',
              { ...route, ...extra },
              { files: { document: [basename(path), data] }, timeout: 180 },
            ),
          );
        } catch (again) {
          if (!(again instanceof TelegramError)) throw again;
          log.warn('telegram: file not sent:', basename(path), again.message);
          continue;
        }
      }
      ids.push(String(r['message_id']));
      this.sent(route, r['message_id'], `[file: ${basename(path)}]`, true);
    }
    return ids;
  }

  // Send the files (photos and videos as albums of up to 10, other files as documents) with the comment as the first
  // one's caption (posted before them when too long). The ts of the message carrying the caption (the first file's);
  // throws when Telegram took nothing. `find` is moot: Telegram answers with the message at once.
  async upload(
    channel: string,
    thread: string | null,
    paths: string[],
    comment: string | null = null,
    _find = false,
  ): Promise<string | null> {
    if (this.isGuest(channel)) return this.guestUpload(String(channel), thread, paths, comment);
    await this.ensureMe();
    const route = this.route(channel, thread);
    const groups: Record<'photo' | 'video' | 'document', [string, Uint8Array][]> = {
      photo: [],
      video: [],
      document: [],
    };
    for (const p of paths) {
      try {
        if (statSync(p).size > MAX_UPLOAD) {
          log.warn('telegram: file too big to send (50 MB limit):', basename(p));
          continue;
        }
        groups[kindOf(p)].push([p, new Uint8Array(readFileSync(p))]);
      } catch (error) {
        log.warn('telegram: file unreadable:', basename(p), String(error));
      }
    }
    const media = [...groups.photo, ...groups.video];
    const batches: [string, Uint8Array][][] = [];
    for (let i = 0; i < media.length; i += 10) batches.push(media.slice(i, i + 10));
    for (let i = 0; i < groups.document.length; i += 10) batches.push(groups.document.slice(i, i + 10));
    const caption = this.caption(comment);
    let first: string | null = null;
    if (comment && (caption === null || !batches.length))
      first = await this.post(channel, thread, comment, { md: comment });
    for (const b of batches) {
      const ids = await this.sendFiles(route, b, first === null ? caption : null);
      if (ids.length && first === null) first = ids[0] ?? null;
    }
    if (first === null && (batches.length || comment))
      throw new Error("Telegram didn't accept the files or the message");
    if (first !== null) this.changed(String(channel), thread || first);
    return first;
  }

  // Replace the caption of a message carrying files. A message that is plain text (the comment was too long for a
  // caption and went out on its own) is edited as text instead. A caption holds 1024 characters: a longer one is cut to
  // fit (and logged). Throws when Telegram refuses.
  async updateCaption(channel: string, ts: string, md: string): Promise<void> {
    const cid = String(channel);
    if (this.isGuest(cid)) {
      await this.guestShow(cid, md, this.turnFiles(cid));
      this.guestShown(cid, md);
      return;
    }
    const id = this.headOf(cid, ts);
    const e = this.entry(cid, id);
    let asText = e !== null && !e.upload;
    if (!asText) {
      const text = emoji(md || '');
      let html = fmt.toHtml(text).trim();
      let limit = text.length;
      if (html.length > CAPTION_LIMIT) {
        while (html.length > CAPTION_LIMIT && limit > 40) {
          limit = Math.floor((limit * 3) / 4);
          html = fmt.toHtml(fmt.truncate(text, limit)).trim();
        }
        log.warn(`telegram: the new caption is too long for a caption (${text.length} characters), sent shortened`);
      }
      try {
        await this.call('editMessageCaption', {
          chat_id: this.chatId(channel),
          message_id: int(id),
          caption: html,
          parse_mode: 'HTML',
        });
        this.logText(cid, id, text);
      } catch (error) {
        if (!(error instanceof TelegramError)) throw error;
        if (error.description.includes('not modified')) return;
        asText = error.description.includes('no caption'); // a text message after all
        if (!asText) throw error;
      }
    }
    if (asText) await this.edit(channel, id, '', { md });
    this.changed(cid, this.index.get(pair(cid, id)) || id);
  }

  // The newest message with files the bot sent in this chat after `since` (a message id of this chat, or an epoch
  // time), from the local log.
  async findUpload(channel: string, since: string | number): Promise<string | null> {
    const cid = String(channel);
    const s = String(since);
    const epoch = /^\d+(\.\d+)?$/.test(s) && Number(s) > 1e9 ? Number(s) : 0;
    // a message id of another chat (a draft's topic in the owner's DM) means nothing here: then the newest upload
    const after = /^\d+$/.test(s) && !epoch && this.index.has(pair(cid, s)) ? Number(s) : 0;
    const found: [number, number][] = [];
    for (const [k, entries] of this.logs) {
      if (unpair(k)[0] !== cid) continue;
      for (const e of entries) if (e.upload) found.push([Number(e.id), Number(e.at || 0)]);
    }
    const newer = found.filter(([i, at]) => i > after && at > epoch).map(([i]) => i);
    return Promise.resolve(newer.length ? String(Math.max(...newer)) : null);
  }

  // [path here, ''] of one file of a message saved under FILES/<folder>, else ['', why not].
  async fetch(file: Json, folder: string): Promise<[string, string]> {
    return this.save(file, folder, new Set());
  }

  // fetch(), where `used` holds the names this download already took (added to).
  private async save(file: Json, folder: string, used: Set<string>): Promise<[string, string]> {
    if (!file['file_id']) return ['', 'Telegram gave no file id for it'];
    const fid = idOf(file['file_id']);
    let fname = (str(file['name']) || fid.slice(0, 12)).replace(/[^\p{L}\p{N}_.-]+/gu, '_').slice(0, 80);
    const dest = join(this.files, folder);
    let path: string;
    try {
      const big = Number(file['size'] || 0) > MAX_DOWNLOAD;
      const info = big ? {} : rec(await this.call('getFile', { file_id: fid }));
      if (big || Number(info['file_size'] || 0) > MAX_DOWNLOAD) {
        log.warn('telegram: file too big for a bot to download (20 MB limit):', fname);
        return ['', 'it is over the 20 MB a bot can download'];
      }
      const data = await this.fetchBytes(str(info['file_path']));
      mkdirSync(dest, { recursive: true });
      // the same file again keeps its name; another of that name gets a suffix
      const taken = new Set([...used, ...readdirSync(dest).filter((n) => this.saved.get(join(dest, n)) !== fid)]);
      fname = freeName(fname, taken);
      used.add(fname);
      path = join(dest, fname);
      this.saved.set(path, fid);
      writeFileSync(path, data);
      chmodSync(path, 0o644);
    } catch (error) {
      log.warn('telegram: file download failed:', fname, this.scrub(error).slice(0, 80));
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

  // --- history --------------------------------------------------------------------------------------------------------

  private threadMessage(e: Entry): ThreadMessage {
    const raw = e.text || '';
    const me = Boolean(e.me);
    return {
      ts: String(e.id),
      user: e.bot && !me ? '' : String(e.user),
      name: me ? NAME : e.name || this.name(e.user),
      text: me ? raw.trim() : this.clean(raw),
      raw_text: raw,
      files: [...e.files],
      bot: Boolean(e.bot),
      me,
      mentioned: Boolean(e.mentioned),
      edited: Boolean(e.edited),
      deleted: false, // Telegram does not report deletions
      at: Number(e.at || 0),
      notice: false,
      native: null,
    };
  }

  private sorted(entries: Entry[]): ThreadMessage[] {
    const seen = new Set<string>();
    const out: ThreadMessage[] = [];
    for (const e of [...entries].sort((a, b) => Number(a.id) - Number(b.id))) {
      if (seen.has(e.id)) continue;
      seen.add(e.id);
      out.push(this.threadMessage(e));
    }
    return out;
  }

  // Every message of the thread from the local log, its root first (a topic's root is the message that started it,
  // when that lives outside the topic); null when the bot has seen nothing there.
  async replies(channel: string, thread: string): Promise<ThreadMessage[] | null> {
    const cid = String(channel);
    const th = String(thread || '');
    const top = this.logs.get(pair(cid, '')) ?? [];
    const starts = new Set([th, this.origin.get(`${cid}:${th}`)]);
    const msgs = this.sorted([...top.filter((e) => starts.has(e.id)), ...(this.logs.get(pair(cid, th)) ?? [])]);
    return Promise.resolve(msgs.length ? msgs : null);
  }

  // The thread from the local log (a new top-level message: the few just before it), oldest first. `since`: only
  // messages from that ts on.
  async threadMessages(
    channel: string,
    thread: string | null,
    triggerTs: string,
    since: string | null = null,
  ): Promise<ThreadMessage[]> {
    const cid = String(channel);
    const th = String(thread || '');
    const trigger = String(triggerTs || '');
    const top = this.logs.get(pair(cid, '')) ?? [];
    let entries: Entry[];
    if (th && th !== trigger) {
      const starts = new Set([th, trigger, this.origin.get(`${cid}:${th}`)]);
      entries = [...top.filter((e) => starts.has(e.id)), ...(this.logs.get(pair(cid, th)) ?? [])];
    } else {
      const dm = this.isDm(cid);
      const at = top.find((e) => e.id === trigger)?.at ?? now();
      const window = dm ? RECENT_DM : RECENT;
      entries = top
        .filter((e) => at - window <= e.at && e.at <= at && (!/^\d+$/.test(trigger) || Number(e.id) <= Number(trigger)))
        .slice(-(dm ? DM_LINES : 12));
    }
    const msgs = this.sorted(entries);
    return Promise.resolve(since ? msgs.filter((m) => Number(m.ts) >= Number(since)) : msgs);
  }

  // When the message was sent: its ts is a message id, so the time the log kept with it (0 when unknown).
  sentAt(msg: ThreadMessage): number {
    return Number(msg.at || 0);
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
