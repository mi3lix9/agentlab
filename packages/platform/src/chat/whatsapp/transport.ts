// The WhatsApp transport (the contract is transport.ts): the owner's own account, linked as a device to GOWA (the
// go-whatsapp-web-multidevice sidecar, on a network only the companion shares with it); GOWA's webhook in, its REST API
// out.
//
// The rule this module owns: the account is the owner's, so what it writes reads as theirs.
// - Calls are the owner's own messages (is_from_me), and in a 1:1 chat with someone the owner gave access to (the
//   `access` setting: the owner's "/leafy /allow" in that chat, or the hub), that person's messages; never theirs in a
//   group. Either way only a message starting with the trigger word, or a WhatsApp reply to one of its own messages in
//   that chat; anything else, the owner's notes in their self chat too, is not for it. Nobody else's message reaches
//   routing, gets an answer or even a refusal (a refusal would be the owner's account writing to a stranger).
// - It writes only in the owner's self chat ("Message yourself"), or in a chat where the owner called it within
//   CALL_WINDOW_MS: by starting a message with the trigger word (/leafy), or by quoting one of its messages; or in the 1:1
//   chat of a person with access, within CALL_WINDOW_MS of their last call and while they still have it. Never anywhere
//   else, never in bulk (paced, at most fmt.MESSAGES messages per answer). The one way to start a chat is openDm(), which
//   the companion calls only for a message the owner told it to send to one of their contacts: it opens that 1:1 chat for
//   OPENED_MS, and the contact's reply that quotes the message sent there (and nothing else they write) reaches the
//   companion as a linked reply for REPLY_WINDOW_MS (never a call, never a reason to write back). A call outside the
//   self chat (a person's, or the owner's when its answer is slow) gets only 👀 and one status message edited in
//   neutral words (statusMessage) before its answer: no edits elsewhere.
//   The owner's /allow or /deny in a 1:1 chat gets ✅ and one line there (they said it openly), for COMMAND_REPLY_MS.
// - send() is the only caller of GOWA's send and change routes, and asks maySend first; call() refuses any route not
//   in ENDPOINTS. Every message starts with its writer's name (fmt.signature of writer(): the companion that sent it on
//   a shared channel), so people see who writes. Its own messages coming back are known by the ids it sent (`sent`,
//   kept under `wa:sent`), never by their text: a person's message that starts like a signature is still theirs.
// Ids: a chat is its JID; ts are minted here (WhatsApp's message ids are not numbers) and mapped to (chat, message id);
// a thread is the ts of a reply chain's root. GOWA keeps its own store; what the companion took as a call and what it
// sent are logged here, capped, under `wa:` in the companion store; nothing else is kept.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { Server } from 'bun';
import { Effect } from 'effect';
import { GowaLink, WhatsAppError, type Fetcher, type Files } from './link.ts';
import type { Channel } from '../../companion/index.ts';
import * as fs from '../../files/fs.ts';
import { edge } from '../../io/edge.ts';
import { ListenError } from '../../io/errors.ts';
import { after, every, pause, type Timer } from '../../io/time.ts';
import {
  moveCallStatus,
  moveStatusDue,
  STATUS_DUE,
  type CallStatusEvent,
  type CallStatusState,
  type StatusDueState,
} from './machines.ts';
import * as background from '../later.ts';
import { agentName, OUTBOX_FILE_MAX, OUTBOX_FILE_MAX_MB } from '../limits.ts';
import { pickUser } from '../people.ts';
import { EMOJI, partly } from '../text.ts';
import { asRecord as rec, asRecords as arr, asScalarString as str } from '../../utils/json.ts';
import { canState } from '../../utils/machine.ts';
import { say } from '../when.ts';
import { CONTEXT, lookback } from '../context.ts';
import { writer } from '../writer.ts';
import * as fmt from './format.ts';
import type {
  Json,
  Message,
  ThreadMessage,
  ConversationKind,
  AddressEntry,
  ChannelContext,
  ChannelStore,
  Matcher,
  OnAction,
  OnChange,
  OnMessage,
  Person,
  PostOptions,
  Problem,
  WebhookTransport,
} from '../contract.ts';
import type { Logger } from '../../log/index.ts';
import { errorText, escapeRegExp } from '../../utils/text.ts';
import { DAY_MS, fromIso, HOUR_MS, MINUTE_MS, SECOND_MS } from '../../utils/time.ts';
import { adapter } from '@agentlab/core/chat-apps';
import { hasName } from '@agentlab/core/people-names';

export const PORT = 8791; // the webhook GOWA posts to (http://companion:8791/whatsapp)
export const CALL_WINDOW_MS = DAY_MS; // a call opens its chat for a day; each new call there renews it
export const OPENED_MS = 5 * MINUTE_MS; // openDm opens a contact's chat for the owner's message this long
export const REPLY_WINDOW_MS = 7 * DAY_MS; // a contact's quoted reply to such a message reaches the companion this long
export const CONTACTS_MS = HOUR_MS; // the owner's contacts are read again this often
// a person's status message: edited at most this often, and only while WhatsApp still lets it be edited (~15 min)
export const STATUS_GAP_MS = 45 * SECOND_MS;
export const STATUS_EDITABLE_MS = 14 * MINUTE_MS;
export const DONE = 'Done.';
export const IN_T3 = 'Continued in T3.'; // the owner's call they took over in T3: its answer is there
export const COMMAND_REPLY_MS = MINUTE_MS; // the owner's /allow or /deny in a 1:1 chat opens it this long, for its answer
export const STATUS_DELAY_MS = 5 * SECOND_MS; // the owner's call outside the self chat shows a status message only when slower
export const STATUS_EVERY_MS = 30 * SECOND_MS; // between reads of the link's state
export const RECONNECT_MS = MINUTE_MS; // a bridge that just started has this long to restore a session before it counts unlinked
export const LINK_FOR_MS = 5 * MINUTE_MS; // a hub ask to link shows its QR or code this long
export const LINK_POLL_MS = 2 * SECOND_MS; // ...checked this often
export const PER_CHAT_GAP_MS = 1.5 * SECOND_MS; // pacing: between messages in one chat
export const PER_MINUTE = 20; // ...messages a minute in all
export const MAX_BODY = 1 << 20;
export const LOG_PER_CHAT = 500;
export const LOG_CHATS = 200;
export const LOG_TEXT = 4096;
export const IDS_MAX = 5000;
// What a refusal names a person by, in place of their number; findUser accepts it back.
const CONTACT_ALIAS = /^contact:[0-9a-f]{8}$/;
const aliasOf = (jid: string): string => `contact:${createHash('sha256').update(jid).digest('hex').slice(0, 8)}`;
// GOWA's media types (its webhook's fields and its store's media_type): [extension when unnamed, what people call it]
export const MEDIA: Readonly<Record<string, readonly [string, string]>> = {
  image: ['.jpg', 'photo'],
  video: ['.mp4', 'video'],
  video_note: ['.mp4', 'video note'],
  audio: ['.ogg', 'voice note or audio, no transcript'],
  document: ['', 'document'],
  sticker: ['.webp', 'sticker'],
};
const NO_MEDIA = 'does not contain downloadable media'; // GOWA's answer to a download of a message without media
const PERSON_JID = '@s.whatsapp.net';
const GROUP_JID = '@g.us';
// a person (by number or hidden id) or a group: never status, broadcast lists or channels
export const CHATS = [PERSON_JID, '@lid', GROUP_JID];

// A 1:1 chat's id: a phone number's JID or a hidden id (@lid).
export const isPersonJid = (jid: string): boolean => jid.endsWith(PERSON_JID) || jid.endsWith('@lid');
// A phone number's JID, from its digits.
export const personJid = (digits: string): string => `${digits}${PERSON_JID}`;
export const UNLINKED = 'unlinked@s.whatsapp.net'; // the owner's chat before they linked: a chat maySend never allows
export const HUB_LINE = 'Decide on the hub: its Approvals list has this.'; // what buttons become in the self chat
// the owner's, after the trigger word: "/leafy /allow"
export const COMMAND = /^\/(allow|deny|remove)$/i;

// What WhatsApp did to the account: logged_out | locked | banned (until), with its code and reason.
export interface Hold {
  state?: 'logged_out' | 'locked' | 'banned';
  code?: number;
  reason?: string;
  until?: number;
}

// wa:meta, as Python kept it; every time in it is epoch ms but `last`. owner, owner_lid: the linked account; calls:
// {chat: when the owner last called it there}; guests: {1:1 chat: {who, at}}: when the person with access there last
// called it; last: the newest ts minted (a ts, in seconds: see mint()); hold: what WhatsApp did to the account;
// timelock: {until}; names: {JID: the name WhatsApp showed}; heard: the newest message time GOWA told it of (a replay
// starts there); commands: {1:1 chat: when the owner last sent /allow or /deny}; opened: {1:1 chat: when openDm last
// opened it for a message the owner asked for}; lids: {hidden id: the number WhatsApp showed it with}
export interface Meta {
  owner: string;
  owner_lid: string;
  calls: Record<string, number>;
  guests: Record<string, { who: string; at: number }>;
  last: number;
  hold: Hold;
  timelock: { until?: number };
  names: Record<string, string>;
  heard: number;
  commands: Record<string, number>;
  opened: Record<string, number>;
  lids: Record<string, string>;
}

// One logged message (wa:log:<chat>): a call it took, or a message it sent (me).
export interface Entry {
  ts: string;
  id: string;
  thread: string;
  user: string;
  name: string;
  me: boolean;
  text: string;
  at: number;
  files?: Json[];
  mentioned?: boolean;
  quoted?: string; // a call by a WhatsApp reply: the id of its own message replied to
  replied?: Replied; // a call by a WhatsApp reply to someone else's message: that message
  upload?: string; // its media type ('image', 'video', 'document')
  edited?: boolean;
  call?: CallStatusState; // a call's status message, where it stands (fsm.CALL_STATUS)
  status?: boolean; // ...as a log from before CALL_STATUS had it (read once into `call` on load)
  word?: string; // ...what it says now
  shown?: number; // ...when it last changed
  moved?: string; // ...the ts of the status message that took over once this one could no longer be edited
}

// The message a call replies to, as GOWA's webhook carried it: its id, its sender's JID and its words (or caption).
export interface Replied {
  id: string;
  from: string;
  text: string;
}

interface Due {
  chat: string;
  thread: string;
  state: StatusDueState;
}

const END_WORD = { finish: DONE, to_t3: IN_T3 } as const;

// A call's status message, ended or not (one edited into the answer or moved on is a plain message now).
function isStatus(e: Entry): boolean {
  return e.call === 'working' || e.call === 'done' || e.call === 'in_t3';
}

// A log entry from before CALL_STATUS: its status flag and last word read as the state they meant.
function callOf(e: Entry): CallStatusState | undefined {
  if (e.status) return e.word === DONE ? 'done' : e.word === IN_T3 ? 'in_t3' : 'working';
  return e.moved ? 'moved' : undefined;
}

type Results = Json;

function why(error: unknown): string {
  return errorText(error);
}

// The store row naming the GOWA device a session was linked under, when it was linked elsewhere first (a companion's
// own bridge, before the channels service took the session over): the same device, so the phone stays linked.
export const DEVICE_KEY = 'wa:device';

// The GOWA device this channel speaks as: the one its session was linked under, else its own id.
export function deviceOf(ctx: ChannelContext): string {
  return str(ctx.store.storeAll()[DEVICE_KEY]) || ctx.id;
}

function now(): number {
  return Date.now();
}

// An RFC 3339 time from GOWA as epoch ms (0 when there is none).
export function until(value: unknown): number {
  const s = str(value);
  if (!/^\d{4}-\d{2}-\d{2}/.test(s)) return 0;
  return fromIso(s);
}

// '491701234567:12@s.whatsapp.net' (a device of the account) -> '491701234567@s.whatsapp.net'.
export function bare(jid: string): string {
  const at = jid.indexOf('@');
  if (at < 0) return '';
  const user = jid.slice(0, at).split(':')[0]?.split('.')[0] ?? '';
  return `${user}@${jid.slice(at + 1)}`;
}

function fresh(): { meta: Meta; status: WhatsappTransport['status'] } {
  return {
    meta: {
      owner: '',
      owner_lid: '',
      calls: {},
      guests: {},
      last: 0,
      hold: {},
      timelock: {},
      names: {},
      heard: 0,
      commands: {},
      opened: {},
      lids: {},
    },
    status: { okAt: 0, upSince: 0, connected: false, loggedIn: false, error: '' },
  };
}

export class WhatsappTransport implements WebhookTransport {
  readonly ctx: ChannelContext;
  private readonly log: Logger;
  readonly APP = 'WhatsApp' as const;
  readonly ACTS_AS_OWNER = false; // Slack's owner token (errands, team and dry-run modes): not this
  readonly HISTORY = false; // it keeps its own log of calls and answers
  readonly KNOWS_DELETIONS = false; // its log is capped: a message missing from it is only old
  readonly PUBLIC_BOT = false; // only the owner's own messages ever reach it
  readonly TOPICS = false;
  readonly GROUP_TOPICS = false;
  readonly OWN_ACCOUNT = true; // it is the owner's account: see the top of this file
  readonly REPLIES_ONLY = true; // only the trigger word or a reply to its own message reaches it (onWaMessage)
  readonly TRIGGER = true; // the owner picks the word that calls it (config.FEATURES)
  readonly NATIVE = false;
  readonly SIGNS = true;
  readonly GROUP_DIRECT = false;
  readonly TEAM_GROUPS = false;
  readonly GROUP_ACCESS = false;
  readonly GUEST_FILES = false;
  readonly AUTO_SETTLE = true;
  readonly ROUTE_BY_NAME = true;
  readonly GONE = ['not found', 'too old']; // GOWA's errors meaning the message to change is gone or too old

  // What tests replace: GOWA's address and the fetch reaching it, the store, waiting, and the status timer.
  gowa: GowaLink;
  comp: ChannelStore;
  sleep: (ms: number) => Promise<void>;
  schedule: (ms: number, fn: (arg: string) => Promise<void>, arg: string) => void;
  linkForMs = LINK_FOR_MS;
  linkPollMs = LINK_POLL_MS;

  // The transport's state, public for tests (Python's module globals).
  meta: Meta;
  status: { okAt: number; upSince: number; connected: boolean; loggedIn: boolean; error: string };
  logs = new Map<string, Entry[]>(); // chat -> its log
  index = new Map<string, Map<string, string>>(); // chat -> message id -> ts
  sent: string[] = []; // message ids it sent (newest last): never a call
  seen: string[] = []; // message ids already handed on: GOWA retries a webhook, a replay reads them again
  groups: { at: number; names: Record<string, string> } = { at: 0, names: {} }; // group JID -> subject, hourly
  contacts: { at: number; names: Record<string, string> } = { at: 0, names: {} }; // the owner's contacts: JID -> name
  linking = { gen: 0, until: 0 }; // the hub's link ask under way
  due = new Map<string, Due>(); // a thinking line's ts -> the owner's call's status, not sent yet
  handlers: OnMessage[] = [];
  readonly actions: [Matcher, OnAction][] = [];
  badSignatures = 0;
  dirty = new Set<string>(); // 'meta', 'ids' or a chat whose log changed
  gone = new Set<string>(); // chats whose log was dropped
  loaded = false;
  private readonly watchers: OnChange[] = [];
  private paced = new Map<string, number>();
  private saved = new Map<string, string>(); // '<folder>/<message id>/<kind>' -> where fetchFile() saved that media
  private minute: number[] = [];
  private flushed = 0;
  private failedWhy = '';
  private sending: Promise<unknown> = Promise.resolve(); // a send until its message id is recorded: an echo waits
  private stopped = false;
  private up = false; // paired and connected at the last read
  private server: Server<undefined> | null = null;
  private beat: Timer | null = null;

  constructor(
    ctx: ChannelContext,
    opts: {
      base?: string;
      fetcher?: Fetcher;
      comp?: WhatsappTransport['comp'];
      sleep?: (ms: number) => Promise<void>;
    } = {},
  ) {
    this.ctx = ctx;
    this.log = ctx.log;
    const base = opts.base ?? ctx.connection?.base;
    this.gowa = new GowaLink({
      device: deviceOf(ctx),
      env: () => this.ctx.secret.required(adapter('whatsapp').secrets.token),
      ...(base ? { base } : {}),
      ...(opts.fetcher ? { fetcher: opts.fetcher } : {}),
    });
    this.comp = opts.comp ?? this.ctx.store;
    this.sleep = opts.sleep ?? pause;
    this.schedule = (ms, fn, arg) => {
      after(ms, () => {
        background.later(this.log, 'whatsapp status', () => fn(arg));
      });
    };
    const start = fresh();
    this.meta = start.meta;
    this.status = start.status;
  }

  // Forget everything it holds in memory (a test's fresh start; what is stored stays).
  reset(): void {
    const start = fresh();
    this.meta = start.meta;
    this.status = start.status;
    this.logs = new Map();
    this.index = new Map();
    this.sent = [];
    this.seen = [];
    this.groups = { at: 0, names: {} };
    this.contacts = { at: 0, names: {} };
    this.linking = { gen: 0, until: 0 };
    this.due = new Map();
    this.badSignatures = 0;
    this.dirty = new Set();
    this.gone = new Set();
    this.paced = new Map();
    this.saved = new Map();
    this.minute = [];
    this.flushed = 0;
    this.failedWhy = '';
    this.gowa.forget();
    this.loaded = true;
  }

  // --- GOWA -------------------------------------------------------------------------------------------------------

  // One of GOWA's routes, through the link (ENDPOINTS) -> its `results`. Throws WhatsAppError.
  async call(
    method: string,
    route: string,
    opts: { query?: Json; body?: Json; files?: Files; ids?: Record<string, string> } = {},
  ): Promise<Results> {
    return this.gowa.call(method, route, opts);
  }

  // A file GOWA serves from its statics (a QR code, a downloaded attachment).
  private async staticFile(path: string): Promise<Uint8Array> {
    return this.gowa.staticFile(path);
  }

  signed(body: Uint8Array | string, header: string): boolean {
    return this.gowa.signed(body, header);
  }

  // --- persisted state --------------------------------------------------------------------------------------------

  load(): void {
    if (this.loaded) return;
    this.loaded = true;
    let rows: Record<string, unknown>;
    try {
      rows = Object.fromEntries(Object.entries(this.comp.storeAll()).filter(([k]) => k.startsWith('wa:')));
    } catch (error) {
      this.log.warn('whatsapp state unavailable:', String(error).slice(0, 80));
      return;
    }
    Object.assign(this.meta, rec(rows['wa:meta']));
    this.sent = (Array.isArray(rows['wa:sent']) ? rows['wa:sent'] : []).map(String).slice(-IDS_MAX);
    this.seen = (Array.isArray(rows['wa:seen']) ? rows['wa:seen'] : []).map(String).slice(-IDS_MAX);
    for (const [k, entries] of Object.entries(rows)) {
      if (!k.startsWith('wa:log:')) continue;
      const chat = k.slice(7);
      const list = (Array.isArray(entries) ? entries : []) as Entry[];
      for (const e of list) {
        if (e.status === undefined) continue;
        const call = callOf(e);
        delete e.status;
        if (call) e.call = call;
      }
      this.logs.set(chat, list);
      this.index.set(chat, new Map(list.map((e) => [e.id, e.ts])));
    }
    this.ctx.policy.learnOwner(this.meta.owner);
  }

  flush(force = false): void {
    if (!this.dirty.size && !this.gone.size) return;
    if (!force && now() - this.flushed < 3 * SECOND_MS) return;
    const items: Record<string, unknown> = {};
    for (const d of this.dirty) {
      if (d === 'meta') items['wa:meta'] = this.meta;
      else if (d === 'ids') {
        items['wa:sent'] = this.sent;
        items['wa:seen'] = this.seen;
      } else if (this.logs.has(d)) items[`wa:log:${d}`] = this.logs.get(d);
    }
    const gone = [...this.gone].map((c) => `wa:log:${c}`);
    const payload = JSON.parse(JSON.stringify(items)) as Record<string, unknown>;
    this.dirty.clear();
    this.gone.clear();
    this.flushed = now();
    try {
      this.comp.storePut(payload);
      if (gone.length) this.comp.storeDelete(gone);
    } catch (error) {
      this.log.warn('whatsapp state not saved:', String(error).slice(0, 80));
    }
  }

  // A new ts: the time now, made unique and growing (ts compare as numbers). A ts is WhatsApp's own id here, in epoch
  // seconds with microseconds: never a time of ours, so it stays in seconds.
  private mint(): string {
    const at = Math.max(now() / 1000, this.meta.last + 1e-6);
    const ts = at.toFixed(6);
    this.meta.last = Number(ts);
    this.dirty.add('meta');
    return ts;
  }

  // Add a message id to a capped list (sent, seen).
  private remember(ids: string[], mid: string): void {
    ids.push(mid);
    ids.splice(0, Math.max(0, ids.length - IDS_MAX));
    this.dirty.add('ids');
  }

  private logAdd(chat: string, entry: Entry): void {
    let list = this.logs.get(chat);
    if (!list) {
      list = [];
      this.logs.set(chat, list);
    }
    list.push({ ...entry, text: (entry.text || '').slice(0, LOG_TEXT) });
    this.tsMap(chat).set(entry.id, entry.ts);
    for (const e of list.splice(0, Math.max(0, list.length - LOG_PER_CHAT))) this.index.get(chat)?.delete(e.id);
    this.dirty.add(chat);
    while (this.logs.size > LOG_CHATS) {
      let oldest = '';
      let oldestAt = Infinity;
      for (const [c, l] of this.logs) {
        const at = l.length ? Number(l.at(-1)?.ts) : 0;
        if (at < oldestAt) [oldest, oldestAt] = [c, at];
      }
      this.logs.delete(oldest);
      this.index.delete(oldest);
      this.gone.add(oldest);
      this.dirty.delete(oldest);
    }
  }

  private tsMap(chat: string): Map<string, string> {
    let m = this.index.get(chat);
    if (!m) {
      m = new Map();
      this.index.set(chat, m);
    }
    return m;
  }

  // The ts of a WhatsApp message id in this chat, if it is logged.
  tsOf(chat: string, wid: string): string | undefined {
    return this.index.get(chat)?.get(wid);
  }

  entry(chat: string, ts: string | null | undefined): Entry | undefined {
    return this.logs.get(chat)?.find((e) => e.ts === String(ts));
  }

  // The WhatsApp message id behind a ts of this chat ('' when unknown).
  waId(chat: string, ts: string | null | undefined): string {
    const e = ts ? this.entry(chat, ts) : undefined;
    return e ? String(e.id) : '';
  }

  private changed(channel: string, ts: string | null | undefined): void {
    const watchers = [...this.watchers];
    for (const fn of watchers) {
      try {
        fn(channel, ts ?? '');
      } catch (error) {
        this.log.warn('change watcher failed:', error);
      }
    }
  }

  // fn(channel, ts) after it posts, edits or uploads anything, and for every call it takes.
  onChange(fn: OnChange): void {
    this.watchers.push(fn);
  }

  // --- the account ------------------------------------------------------------------------------------------------

  // A JID without its device part (a method, so a test can stand in another number).
  bare(jid: string): string {
    return bare(jid);
  }

  // The owner's "Message yourself" chat, by number and by hidden id: nobody else can see it.
  selfChats(): Set<string> {
    return new Set([this.meta.owner, this.meta.owner_lid].filter(Boolean));
  }

  // The account linked is `owner`'s: a different number than before replaces the owner and forgets every call.
  private linked(owner: string): void {
    if (owner !== this.meta.owner) {
      if (this.meta.owner)
        this.log.info('whatsapp: linked to another number; the chats it was called in are forgotten');
      Object.assign(this.meta, { owner, owner_lid: '', calls: {}, guests: {}, commands: {} });
      this.ctx.policy.learnOwner(owner);
    }
    if (this.meta.hold.state === 'logged_out' || this.meta.hold.state === 'locked') this.meta.hold = {};
    this.dirty.add('meta');
  }

  // GOWA serves several devices: create the companion's once.
  private async ensureDevice(): Promise<void> {
    if (await this.gowa.ensureDevice()) this.log.info('whatsapp: created its device in the bridge');
  }

  // Read where the link stands from GOWA: reachable, logged in, connected, and as whom.
  async refresh(): Promise<void> {
    let st: Results;
    try {
      st = await this.call('GET', '/devices/{device}/status');
    } catch (error) {
      this.status.error = why(error);
      // GOWA lost its devices (a new volume): make the companion's again (it says 500)
      if (this.status.error.includes('not found')) await this.ensureDevice().catch(() => undefined);
      return;
    }
    if (!this.status.upSince || now() - this.status.okAt > 2 * STATUS_EVERY_MS + 30 * SECOND_MS)
      this.status.upSince = now();
    Object.assign(this.status, {
      okAt: now(),
      error: '',
      connected: Boolean(st['is_connected']),
      loggedIn: Boolean(st['is_logged_in']),
    });
    const owner = this.bare(str(st['jid']));
    if (this.status.loggedIn && owner) this.linked(owner);
  }

  // The phone was linked and WhatsApp hasn't said otherwise, but the bridge, up for less than RECONNECT_MS, isn't logged
  // in yet: it restores the session a few seconds after it starts. Not a lost link.
  reconnecting(): boolean {
    return (
      Boolean(this.meta.owner) &&
      !this.status.loggedIn &&
      !this.meta.hold.state &&
      now() - (this.status.upSince || 0) < RECONNECT_MS
    );
  }

  // Why nothing can be sent now ('' when it can): not linked, logged out, locked, or a temporary ban in force. While
  // the bridge reconnects it waits for it (up to RECONNECT_MS) first.
  private async blocked(): Promise<string> {
    for (let i = 0; i < RECONNECT_MS / (2 * SECOND_MS); i++) {
      if (!this.reconnecting()) break;
      await this.sleep(2 * SECOND_MS);
      await this.refresh();
    }
    const hold = this.meta.hold;
    if (hold.state === 'banned' && Number(hold.until ?? 0) > now()) return `not sent: ${this.connectionError()}`;
    if (hold.state === 'locked') return 'not sent: WhatsApp locked or banned this number';
    if (!this.status.loggedIn) return 'not sent: WhatsApp is not linked to your phone';
    return '';
  }

  // Load what was kept, create its device in GOWA once and read the link; never fails while unlinked (that is the
  // normal state until the owner links their phone on the hub).
  async connect(): Promise<string> {
    this.load();
    try {
      await this.ensureDevice();
    } catch (error) {
      this.status.error = errorText(error);
      this.log.warn('whatsapp: its bridge is not ready:', this.status.error);
    }
    await this.refresh();
    return this.workspace();
  }

  // wa.me of the owner's own number: it opens their self chat, where they talk to the companion.
  workspace(): string {
    const digits = this.meta.owner.split('@')[0] ?? '';
    return /^\d+$/.test(digits) ? `https://wa.me/${digits}` : '';
  }

  // GOWA answers and, once linked, is connected to WhatsApp; never while WhatsApp keeps the number locked or paused.
  connected(): boolean {
    if (now() - this.status.okAt > 2 * STATUS_EVERY_MS + 30 * SECOND_MS || this.reconnecting()) return false;
    const hold = this.meta.hold;
    if (hold.state === 'locked' || Number(hold.until ?? 0) > now()) return false;
    return this.status.connected || !this.status.loggedIn;
  }

  // Has the owner linked their phone (and it is still linked)?
  paired(): boolean {
    return this.status.loggedIn && Boolean(this.meta.owner);
  }

  pairingDetail(): string {
    if (this.linking.until > now()) return 'linking';
    return this.meta.hold.state === 'logged_out' ? 'logged out' : 'not linked';
  }

  connectionError(): string {
    const hold = this.meta.hold;
    if (hold.state === 'locked') return 'WhatsApp locked or banned this number. Check the WhatsApp app on your phone.';
    if (Number(hold.until ?? 0) > now())
      return `WhatsApp paused this number until ${say(Number(hold.until), 'near')}: ${hold.reason ?? ''}`;
    if (now() - this.status.okAt > 2 * STATUS_EVERY_MS + 30 * SECOND_MS)
      return this.status.error || "its WhatsApp bridge isn't answering";
    const reconnecting = (this.status.loggedIn && !this.status.connected) || this.reconnecting();
    return reconnecting ? 'reconnecting to WhatsApp' : '';
  }

  // What stops it working on WhatsApp now, each with what to do.
  checkSetup(): Promise<Problem[]> {
    const out: Problem[] = [];
    const { hold, timelock } = this.meta;
    if (hold.state === 'locked')
      out.push(['WhatsApp locked or banned this number', 'Check the WhatsApp app on your phone.']);
    else if (hold.state === 'banned' && Number(hold.until ?? 0) > now())
      out.push([
        `WhatsApp paused this number until ${say(Number(hold.until), 'near')}: ${hold.reason ?? ''}`,
        'Wait until then: it sends nothing meanwhile.',
      ]);
    else if (!this.paired() && this.status.okAt && !this.reconnecting())
      out.push([
        hold.state === 'logged_out'
          ? 'WhatsApp was removed from your phone (Linked devices), or the phone was offline for 14 days'
          : 'WhatsApp is not linked to your phone',
        'On the hub: its Channels, WhatsApp, Show a QR code or Link with a code.',
      ]);
    if (Number(timelock.until ?? 0) > now())
      out.push([
        `WhatsApp limits starting new chats until ${say(Number(timelock.until), 'near')}`,
        'Nothing to do: it never starts chats, so its answers go on.',
      ]);
    if (this.badSignatures)
      out.push([
        `${this.badSignatures} webhook calls with a wrong signature were refused`,
        'The bridge and the companion read one key file (whatsapp-gowa.env): restart both with agentctl apply.',
      ]);
    if (!this.status.okAt)
      out.push(["Its WhatsApp bridge isn't answering", this.status.error || 'Restart the companion on the hub.']);
    return Promise.resolve(out);
  }

  // The webhook GOWA posts to, on `port` (0: any free one; tests).
  openWebhook(port = PORT): Server<undefined> {
    return edge.sync(
      Effect.try({
        try: () => Bun.serve({ port, hostname: port ? '0.0.0.0' : '127.0.0.1', fetch: (req) => this.webhook(req) }),
        catch: (cause) => new ListenError({ port, cause }),
      }),
    );
  }

  // One read of the link: once it is up (at start, or after GOWA was down) the calls missed meanwhile are replayed.
  async heartbeat(): Promise<void> {
    await this.refresh();
    const nowUp = this.paired() && this.connected();
    if (nowUp && !this.up) background.later(this.log, 'whatsapp replay', () => this.catchUp());
    this.up = nowUp;
    this.flush();
  }

  // The webhook GOWA posts to, and a read of the link every STATUS_EVERY_MS.
  async serve(): Promise<void> {
    this.load();
    this.stopped = false;
    if (this.ctx.connection?.webhook !== 'host') this.server = this.openWebhook();
    await background.guarded(this.log, 'whatsapp status', () => this.heartbeat());
    await background.guarded(this.log, 'whatsapp contacts', () => this.refreshContacts());
    this.beat = every(
      STATUS_EVERY_MS,
      () => void background.guarded(this.log, 'whatsapp status', () => this.heartbeat()),
    );
  }

  async close(): Promise<void> {
    this.stopped = true;
    this.beat?.cancel();
    this.beat = null;
    await this.server?.stop(true);
    this.server = null;
    this.flush(true);
  }

  // Why the last send failed ('' if it didn't): the rule's reason, or GOWA's.
  lastError(): string {
    return this.failedWhy;
  }

  onMessage(handler: OnMessage): void {
    this.handlers.push(handler);
  }

  // Kept for the contract: WhatsApp has no buttons, so these never fire (decisions are on the hub).
  onAction(matcher: Matcher, handler: OnAction): void {
    this.actions.push([matcher, handler]);
  }

  // --- incoming ---------------------------------------------------------------------------------------------------

  // POST /whatsapp from GOWA: the signature is checked before anything is read from the body.
  async webhook(req: Request): Promise<Response> {
    const size = Number(req.headers.get('Content-Length') ?? 0);
    const path = new URL(req.url).pathname;
    const ours = path === '/whatsapp' || path === `/whatsapp/${this.ctx.id}`;
    if (!ours || req.method !== 'POST' || !(size > 0 && size <= MAX_BODY)) return new Response(null, { status: 404 });
    const body = new Uint8Array(await req.arrayBuffer());
    if (body.length > MAX_BODY) return new Response(null, { status: 404 });
    if (!this.signed(body, req.headers.get('X-Hub-Signature-256') ?? '')) {
      this.badSignatures += 1;
      this.log.warn('whatsapp: refused a webhook call with a wrong signature');
      return new Response(null, { status: 401 });
    }
    let event: Json;
    try {
      event = rec(JSON.parse(new TextDecoder().decode(body)));
    } catch {
      return new Response(null, { status: 400 });
    }
    background.later(this.log, 'whatsapp event', () => this.handleEvent(event)); // after answering: GOWA retries what takes over 10 s
    return new Response(null, { status: 200 });
  }

  // One webhook event whose signature checked out (the server's path; tests call it directly).
  async handleEvent(event: Json): Promise<void> {
    const job = await this.ingest(event);
    if (job) await job();
  }

  // Record an event; -> the job that hands a call to the registered handlers, or null.
  private async ingest(event: Json): Promise<(() => Promise<void>) | null> {
    const kind = str(event['event']);
    const p = rec(event['payload']);
    if (kind === 'message') {
      // a replay reads what came after the newest message it heard of
      this.meta.heard = Math.max(Number(this.meta.heard || 0), until(p['timestamp']));
      return this.onWaMessage(p);
    }
    if (kind === 'message.edited') return this.onEdit(p);
    if (kind === 'device.logged_out' || kind === 'device.temporary_ban' || kind === 'device.reachout_timelock')
      this.onAccount(kind, p);
    return null;
  }

  private async deliver(msg: Message): Promise<void> {
    const handlers = [...this.handlers];
    for (const handler of handlers) await handler(msg);
  }

  // The words that call it, checked (a slash and 1-30 letters, digits or dashes): a shared channel's (the policy's),
  // then the owner's own on the hub; its own default (/<id>) when none is valid. The first is the one it names.
  triggers(): string[] {
    const words = [...this.ctx.policy.triggers(), str(this.ctx.policy.feature('trigger')).trim()];
    const valid = words.filter((w) => /^\/[\p{L}\p{N}_-]{1,30}$/u.test(w));
    return valid.length ? [...new Set(valid)] : [`/${this.ctx.id}`];
  }

  trigger(): string {
    return this.triggers()[0] ?? `/${this.ctx.id}`;
  }

  // The trigger the text starts with, or ''.
  private calledBy(text: string): string {
    return this.triggers().find((w) => new RegExp(`^\\s*${escapeRegExp(w)}(\\s|$)`, 'iu').test(text)) ?? '';
  }

  private triggered(text: string): boolean {
    return this.calledBy(text) !== '';
  }

  // The owner's words without the trigger that called it, an @mention of a number by the person's name.
  ask(text: string | null | undefined): string {
    const word = this.calledBy(text ?? '');
    const words = word
      ? (text ?? '').replace(new RegExp(`^\\s*${escapeRegExp(word)}(\\s+|$)`, 'iu'), '').trim()
      : (text ?? '').trim();
    return this.mentionsNamed(words);
  }

  // An @mention WhatsApp wrote as digits ("@491700000002") as the person's name: the agent never reads a number.
  private mentionsNamed(text: string): string {
    return text.replace(
      /@\+?(\d{6,})(?![\w@])/g,
      (_all, digits: string) => `@${this.nameForAgent(`${digits}${PERSON_JID}`)}`,
    );
  }

  // WhatsApp markup is plain text with a few marks: read as written.
  readable(text: string | null | undefined): string {
    return text ?? '';
  }

  // The chat of the owner's message: the self chat as the owner's JID however it came (by number or hidden id); ''
  // for what is never a conversation with it (status, broadcast lists, channels), and for everything until it knows
  // whose account it is (GOWA's status says, read at once when it doesn't yet).
  private async chatOf(p: Json): Promise<string> {
    if (!this.meta.owner) await this.refresh();
    if (!this.meta.owner) return '';
    const sender = this.bare(str(p['from']));
    const chat = str(p['chat_id']);
    const lid = str(p['chat_lid']);
    const self = this.selfChats();
    if (self.has(chat) || self.has(lid) || (chat && chat === sender)) {
      if (lid && !this.meta.owner_lid) {
        this.meta.owner_lid = lid;
        this.dirty.add('meta');
      }
      return this.meta.owner;
    }
    this.learnLid(chat, lid);
    return CHATS.some((s) => chat.endsWith(s)) ? chat : '';
  }

  // A 1:1 chat that came by number and by hidden id says which number a hidden id is.
  private learnLid(chat: string, lid: string): void {
    if (!chat.endsWith(PERSON_JID) || !lid.endsWith('@lid') || this.meta.lids[lid] === chat) return;
    this.meta.lids[lid] = chat;
    this.dirty.add('meta');
  }

  // Descriptors of a call's media, for fetchFile(): GOWA downloads one only when asked.
  private filesOf(p: Json, chat: string, wid: string): Json[] {
    const out: Json[] = [];
    for (const [kind, [ext]] of Object.entries(MEDIA)) {
      if (!p[kind]) continue;
      const m = rec(p[kind]);
      const fname = str(m['filename']) || `${kind}_${wid.slice(0, 12)}${ext}`;
      out.push({ wa_id: wid, chat, name: fname, kind, mime: str(m['mimetype']) });
    }
    return out;
  }

  // The descriptor of a stored message's media (GOWA's store: media_type, filename, file_length), for fetchFile().
  private storedFiles(m: Json, chat: string): Json[] {
    const kind = str(m['media_type']);
    const known = MEDIA[kind];
    if (!known) return [];
    const wid = str(m['id']);
    const name = str(m['filename']) || `${kind}_${wid.slice(0, 12)}${known[0]}`;
    return [{ wa_id: wid, chat, name, kind, size: Number(m['file_length'] || 0) }];
  }

  // The message a call replies to, when it is not one of its own (quotesIt): as the webhook carried it.
  private repliedOf(p: Json, chat: string): Replied | null {
    const id = str(p['replied_to_id']);
    if (!id || this.quotesIt(chat, id)) return null;
    return { id, from: str(p['replied_to_sender']), text: str(p['quoted_body']).slice(0, LOG_TEXT) };
  }

  private captionOf(p: Json): string {
    for (const kind of ['image', 'video', 'document']) {
      const m = rec(p[kind]);
      if (m['caption']) return str(m['caption']);
    }
    return '';
  }

  // A message -> the job handing it on, only when it is a call: the owner's own (is_from_me), in any chat (the self
  // chat too), not one it sent, starting with the trigger or replying to one of its messages (quotesIt); or a guest's
  // (guestCall). The owner's /allow and /deny in a 1:1 chat are done here and are no call. Anything else is dropped
  // here, unrecorded. at: when it was written (a replay's; else now).
  private async onWaMessage(p: Json, at: number | null = null): Promise<(() => Promise<void>) | null> {
    if (p['is_from_me'] !== true) return this.guestCall(p, at);
    const chat = await this.chatOf(p);
    const wid = str(p['id']);
    if (!chat || !wid) return null;
    const raw = str(p['body']) || this.captionOf(p);
    await this.sending; // an echo of a send still under way waits here until its id is recorded
    if (this.sent.includes(wid) || this.seen.includes(wid)) return null; // its own sends, by id: never a call
    const quoted = str(p['replied_to_id']);
    const own = this.selfChats().has(chat);
    const trigger = this.triggered(raw);
    const command = trigger ? COMMAND.exec(this.ask(raw)) : null;
    if (command) {
      this.remember(this.seen, wid);
      const verb = (command[1] ?? '').toLowerCase();
      return this.personChat(chat) || own ? () => this.command(chat, verb, wid) : null;
    }
    if (!(trigger || this.quotesIt(chat, quoted))) return null; // the self chat too: the owner's notes are no call
    if (p['from_name']) this.meta.names[this.meta.owner] = str(p['from_name']);
    const msg = this.record(
      chat,
      wid,
      quoted,
      raw,
      this.filesOf(p, chat, wid),
      own,
      true,
      '',
      at,
      this.repliedOf(p, chat),
    );
    return () => this.deliver(msg);
  }

  // A WhatsApp reply to one of its own messages in this chat (an answer, status or question): a follow-up of that
  // message's task, trigger or not.
  private quotesIt(chat: string, quoted: string): boolean {
    return Boolean(quoted) && this.sent.includes(quoted) && this.tsOf(chat, quoted) !== undefined;
  }

  // A 1:1 chat with someone else: not the self chat, not a group.
  personChat(chat: string): boolean {
    return isPersonJid(chat) && !this.selfChats().has(chat);
  }

  // Someone else's message is a call only in their 1:1 chat with the owner, from them, while they have access, and
  // starting with the trigger word or replying to one of its messages there; then it runs as their request (routing:
  // hasAccess). Never in a group. at: when they called (a replay's; else now), the start of their CALL_WINDOW_MS.
  private guestCall(p: Json, at: number | null = null): (() => Promise<void>) | null {
    const chat = str(p['chat_id']);
    this.learnLid(chat, str(p['chat_lid']));
    this.learnLid(this.bare(str(p['from'])), str(p['from_lid']));
    const wid = str(p['id']);
    const self = this.selfChats();
    if (!this.meta.owner || !wid || !this.personChat(chat) || self.has(str(p['chat_lid']))) return null;
    const them = new Set([chat, str(p['chat_lid'])].filter(Boolean));
    const sender = new Set([this.bare(str(p['from'])), str(p['from_lid'])].filter(Boolean));
    const who = [...them].sort().find((c) => sender.has(c) && this.ctx.policy.hasAccess(c) && !self.has(c)) ?? '';
    const raw = str(p['body']) || this.captionOf(p);
    const quoted = str(p['replied_to_id']);
    const called = this.triggered(raw) || this.quotesIt(chat, quoted);
    if (!called || this.seen.includes(wid) || this.sent.includes(wid)) return null;
    if (!who) return this.linkedReply(p, them, sender, quoted, raw, at);
    // GOWA's sender_display_name is the name the owner saved for them, else their own (from_name)
    const shown = str(p['sender_display_name']) || str(p['from_name']);
    if (shown) this.meta.names[who] = shown;
    const last = Number(this.meta.guests[chat]?.at ?? 0);
    this.meta.guests[chat] = { who, at: Math.max(last, at ?? now()) };
    this.dirty.add('meta');
    const msg = this.record(
      chat,
      wid,
      quoted,
      raw,
      this.filesOf(p, chat, wid),
      false,
      true,
      who,
      at,
      this.repliedOf(p, chat),
    );
    return () => this.deliver(msg);
  }

  // A contact with no access answering by a WhatsApp reply that quotes a message the owner had it send them (the chat
  // openDm opened within REPLY_WINDOW_MS): handed on flagged `reply`, to be linked to the task that sent it, never a
  // call. Their other messages, and any trigger word of theirs, stay unread. It opens nothing (no call window, no
  // guest), so it can never write back.
  private linkedReply(
    p: Json,
    them: Set<string>,
    sender: Set<string>,
    quoted: string,
    raw: string,
    at: number | null,
  ): (() => Promise<void>) | null {
    const via = [...them].find((c) => sender.has(c) && now() - Number(this.meta.opened[c] ?? 0) < REPLY_WINDOW_MS);
    if (!via || !this.quotesIt(via, quoted)) return null;
    const msg = this.record(
      via,
      str(p['id']),
      quoted,
      raw,
      this.filesOf(p, via, str(p['id'])),
      false,
      true,
      via,
      at,
      this.repliedOf(p, via),
    );
    return () => this.deliver({ ...msg, reply: true });
  }

  // The owner's /allow or /deny (/remove) in a 1:1 chat: give that person access, or take it back. Answered there
  // (✅ on the command and one line: the owner said it openly) and in the self chat, the owner's log of who has it.
  private async command(chat: string, verb: string, wid: string): Promise<void> {
    if (this.selfChats().has(chat)) {
      await this.postBody(
        this.dmOwner(),
        null,
        fmt.render(`Send \`${this.trigger()} /${verb}\` in your chat with the person, not here.`),
      );
      return;
    }
    const word = this.trigger();
    let line: string;
    let there: string;
    if (verb === 'allow') {
      await this.learnName(chat);
      const changed = this.ctx.policy.giveAccess(chat, true);
      line = changed
        ? `**${this.who(chat)}** can call me now: in your chat with them, a message of theirs that starts with ` +
          `\`${word}\`. Anything sensitive waits for your OK. To undo: \`${word} /deny\` there.`
        : `**${this.who(chat)}** could call me already.`;
      there = changed
        ? `${this.name(chat)} can now call me here: start a message with ${word}.`
        : `${this.name(chat)} could already call me here: a message that starts with ${word}.`;
    } else {
      const changed = this.ctx.policy.giveAccess(chat, false);
      delete this.meta.guests[chat]; // their chat closes at once
      this.dirty.add('meta');
      line = changed ? `**${this.who(chat)}** can no longer call me.` : `**${this.who(chat)}** had no access.`;
      there = changed ? `Access removed: I won't answer ${word} here any more.` : 'There was no access to remove.';
    }
    this.meta.commands[chat] = now(); // opens the chat for this answer alone (maySend)
    this.dirty.add('meta');
    this.flush(true);
    await this.send(
      '/message/{id}/reaction',
      chat,
      { phone: chat, emoji: EMOJI['white_check_mark'] ?? '✅' },
      null,
      wid,
    );
    await this.postBody(chat, null, fmt.render(there));
    await this.postBody(this.dmOwner(), null, fmt.render(line));
  }

  // 'Alex (+491700000002)', or the number alone.
  private who(uid: string): string {
    const number = this.number(uid);
    return this.name(uid) === number ? number : `${this.name(uid)} (${number})`;
  }

  // The name WhatsApp shows for the person of a 1:1 chat, from their latest message there (GOWA's store).
  private async learnName(chat: string): Promise<void> {
    let got: Results;
    try {
      got = await this.call('GET', '/chat/{chat}/messages', { query: { limit: 20 }, ids: { chat } });
    } catch (error) {
      if (error instanceof WhatsAppError) return;
      throw error;
    }
    const theirs = arr(got['data']).filter((m) => !m['is_from_me'] && m['sender_display_name']);
    if (!theirs.length) return;
    const latest = theirs.reduce((a, b) => (str(b['timestamp']) > str(a['timestamp']) ? b : a));
    this.meta.names[chat] = str(latest['sender_display_name']);
  }

  // Log a call (the owner's, or `user`'s: a person with access), open its chat for CALL_WINDOW_MS (the owner's calls; a
  // guest's open it in guestCall), and make it the chat Message. at: when it was made (a replay's; else now).
  private record(
    chat: string,
    wid: string,
    quoted: string,
    raw: string,
    files: Json[],
    own: boolean,
    mentioned: boolean,
    user = '',
    at: number | null = null,
    replied: Replied | null = null,
  ): Message {
    const root = quoted ? this.tsOf(chat, quoted) : undefined;
    const rootEntry = root ? this.entry(chat, root) : undefined;
    const thread = rootEntry ? rootEntry.thread || root || null : null;
    const ts = this.mint();
    const by = user || this.meta.owner;
    this.remember(this.seen, wid);
    if (!own && !user) {
      this.meta.calls[chat] = now();
      this.dirty.add('meta');
    }
    this.logAdd(chat, {
      ts,
      id: wid,
      thread: thread ?? '',
      user: by,
      name: this.name(by),
      me: false,
      text: raw,
      at: at ?? now(),
      files,
      mentioned,
      ...(this.quotesIt(chat, quoted) ? { quoted } : {}),
      ...(replied ? { replied } : {}),
    });
    this.flush(true);
    this.changed(chat, thread ?? ts);
    return {
      channel: chat,
      ts,
      thread,
      user: by,
      text: this.ask(raw),
      raw_text: raw,
      files,
      mentioned,
      dm: own,
      bot: false,
      native: null,
    };
  }

  // The owner edited a message: a call's log shows the new words; an edit that adds the trigger is a call, once.
  private async onEdit(p: Json): Promise<(() => Promise<void>) | null> {
    if (p['is_from_me'] !== true) return null;
    const chat = await this.chatOf(p);
    const wid = str(p['original_message_id']);
    const raw = str(p['body']);
    if (!chat || !wid) return null;
    const ts = this.tsOf(chat, wid);
    if (ts) {
      const e = this.entry(chat, ts);
      if (e && !e.me) {
        Object.assign(e, { text: raw.slice(0, LOG_TEXT), edited: true });
        this.dirty.add(chat);
        this.changed(chat, e.thread || ts);
      }
      return null;
    }
    if (this.seen.includes(wid) || this.sent.includes(wid) || !this.triggered(raw)) return null;
    const msg = this.record(chat, wid, '', raw, [], this.selfChats().has(chat), true);
    return () => this.deliver(msg);
  }

  // What WhatsApp did to the account: logged it out, locked it, paused it for a while, or limits new chats.
  private onAccount(kind: string, p: Json): void {
    const at = now();
    const code = Number.parseInt(str(p['code']) || '0', 10) || 0;
    const reason = str(p['reason']);
    if (kind === 'device.logged_out') {
      this.meta.hold = { state: code === 403 || code === 406 ? 'locked' : 'logged_out', code, reason };
      this.status.loggedIn = false;
    } else if (kind === 'device.temporary_ban') {
      const end = until(p['expires_at']) || at + Number(p['expires_in_seconds'] ?? 0) * SECOND_MS; // GOWA's field is in seconds
      this.meta.hold = { state: 'banned', code, reason, until: end };
    } else this.meta.timelock = p['is_active'] ? { until: until(p['ends_at']) || at + DAY_MS } : {};
    this.dirty.add('meta');
    this.flush(true);
    const title =
      kind === 'device.logged_out'
        ? 'WhatsApp logged it out'
        : kind === 'device.temporary_ban'
          ? 'WhatsApp paused the number'
          : 'WhatsApp limits starting new chats';
    this.comp.event('failed', title, { detail: reason || JSON.stringify(p).slice(0, 300), ok: false });
  }

  // The 1:1 chats of the people with access now.
  private guestChats(): string[] {
    return this.ctx.policy.accessList().filter((c) => this.personChat(c));
  }

  // Hand on the calls in this chat that GOWA's webhook didn't deliver (the companion was down, or GOWA gave up after 5
  // tries): GOWA's store has them. The owner's, and in the chat of a person with access theirs too, each through the
  // live checks. Only what came after the newest message it heard of anywhere (nothing before it ever heard one),
  // within CALL_WINDOW_MS, oldest first; those already handed on are skipped.
  async replay(channel: string): Promise<void> {
    const heard = Number(this.meta.heard || 0);
    if (!heard) return;
    const since = Math.max(heard, now() - CALL_WINDOW_MS);
    const guests = this.guestChats().includes(channel);
    const query: Json = guests ? { limit: 50 } : { limit: 50, is_from_me: 'true' };
    let got: Results;
    try {
      got = await this.call('GET', '/chat/{chat}/messages', { query, ids: { chat: channel } });
    } catch (error) {
      this.log.warn('whatsapp: could not replay', channel, error instanceof Error ? error.message : error);
      return;
    }
    const msgs = arr(got['data']).sort((a, b) => until(a['timestamp']) - until(b['timestamp']));
    for (const m of msgs) {
      const at = until(m['timestamp']);
      const mine = m['is_from_me'] === true;
      if (at <= since || !(mine || guests)) continue;
      const payload: Json = {
        id: m['id'],
        chat_id: channel,
        from: m['sender_jid'],
        is_from_me: mine,
        body: str(m['content']),
        sender_display_name: str(m['sender_display_name']),
      };
      const job = await this.onWaMessage(payload, at);
      if (job) await job();
    }
  }

  // Replay the self chat, every chat called within CALL_WINDOW_MS and the chats of the people with access.
  async catchUp(): Promise<void> {
    const called = Object.entries(this.meta.calls)
      .filter(([, at]) => now() - Number(at) < CALL_WINDOW_MS)
      .map(([c]) => c);
    const self = [...this.selfChats()].filter((c) => c !== this.meta.owner_lid);
    for (const channel of new Set([...self, ...called, ...this.guestChats()])) await this.replay(channel);
  }

  // --- people and places ------------------------------------------------------------------------------------------

  // The owner's JID: the account is theirs (its own messages are told apart by ThreadMessage `me`).
  botUser(): string {
    return this.meta.owner || UNLINKED;
  }

  // '+491700000002'; a hidden id has none.
  private number(uid: string): string {
    return uid.endsWith('@lid') ? 'a hidden number' : `+${uid.split('@')[0] ?? ''}`;
  }

  // The name WhatsApp showed with their messages, else the one the owner saved for them, else their number.
  name(uid: string): string {
    return this.meta.names[String(uid)] || this.contacts.names[String(uid)] || this.number(String(uid));
  }

  // The name for the agent: never a phone number.
  nameForAgent(uid: string): string {
    return agentName(this.name(uid));
  }

  // The row of the context table a new message in this chat reads.
  contextKind(channel: string): ConversationKind {
    if (this.selfChats().has(String(channel))) return 'self';
    return this.personChat(String(channel)) ? 'person' : 'group';
  }

  avatar(): string {
    return '';
  }

  // The plain name: it never pings anyone.
  mention(uid: string): string {
    return this.name(uid);
  }

  async refreshContacts(): Promise<void> {
    this.contacts.at = now();
    let got: Results;
    try {
      got = await this.call('GET', '/user/my/contacts');
    } catch (error) {
      this.log.warn('whatsapp: contacts unavailable:', error instanceof Error ? error.message : error);
      return;
    }
    const names: Record<string, string> = {};
    for (const c of arr(got['data'])) {
      const jid = str(c['jid'] ?? c['JID']);
      const name = str(c['name'] ?? c['Name'] ?? c['full_name']).trim();
      if (jid && name && isPersonJid(jid)) names[jid] = name;
    }
    this.contacts = { at: now(), names };
  }

  // The people it may write to: the owner's contacts and everyone whose name it has learned, never the owner themself;
  // the list is read again in the background hourly.
  private people(): Map<string, string> {
    return this.peopleAndTwins().people;
  }

  // The same, with the @lid twin each number has: GOWA lists many contacts twice, by number and by LID.
  private peopleAndTwins(): { people: Map<string, string>; twins: Map<string, string> } {
    if (now() - this.contacts.at > CONTACTS_MS) {
      this.contacts.at = now();
      background.later(this.log, 'whatsapp contacts', () => this.refreshContacts());
    }
    const self = this.selfChats();
    // a name made of marks only (WhatsApp's "." push name) is no name: the saved contact's, else none
    const named = (jid: string): string =>
      [this.meta.names[jid], this.contacts.names[jid]].find((n) => n && hasName(n)) ?? '';
    const out = new Map<string, string>();
    for (const jid of new Set([...Object.keys(this.contacts.names), ...Object.keys(this.meta.names)])) {
      if (isPersonJid(jid) && !self.has(jid)) out.set(jid, named(jid));
    }
    // a hidden id whose number WhatsApp showed with a message is that number's twin
    const twins = new Map<string, string>();
    for (const [lid, number] of Object.entries(this.meta.lids)) {
      if (self.has(number) || (!out.has(lid) && !out.has(number))) continue;
      out.set(number, out.get(number) || out.get(lid) || '');
      out.delete(lid);
      twins.set(number, lid);
    }
    // of exactly one of each under a name, the number is the one
    const byName = new Map<string, string[]>();
    for (const [jid, name] of out) {
      if (name) byName.set(name.toLowerCase(), [...(byName.get(name.toLowerCase()) ?? []), jid]);
    }
    for (const jids of byName.values()) {
      const lid = jids.filter((j) => j.endsWith('@lid'));
      const number = jids.find((j) => !j.endsWith('@lid'));
      if (jids.length === 2 && lid.length === 1 && lid[0] && number) {
        out.delete(lid[0]);
        twins.set(number, lid[0]);
      }
    }
    return { people: out, twins };
  }

  // The owner's contacts with their numbers (a number's JID is its digits; a hidden id has none) and each one's twin.
  addressBook(): AddressEntry[] {
    const { people, twins } = this.peopleAndTwins();
    return [...people].map(([id, name]) => ({
      id,
      name,
      phone: id.endsWith(PERSON_JID) ? `+${id.split('@')[0] ?? ''}` : '',
      email: '',
      handle: '',
      aliases: twins.has(id) ? [twins.get(id) as string] : [],
    }));
  }

  // [JID, ''] for a contact named by name, number or JID; of several of one name the one of `prefer` when exactly one,
  // else [null, who they are]. Only people the owner has: a number nobody saved is not a contact.
  findUser(text: string, prefer: readonly string[] = []): [string | null, string] {
    const t = text.trim();
    const people = this.people();
    const digits = /^\+?[\d\s-]{7,20}$/.test(t) ? t.replace(/\D/g, '') : '';
    const aliased = CONTACT_ALIAS.test(t) ? [...people.keys()].find((id) => aliasOf(id) === t) : undefined;
    const jid = aliased ?? (digits ? personJid(digits) : /^\d+@(?:s\.whatsapp\.net|lid)$/.test(t) ? t : '');
    if (jid) {
      return people.has(jid) ? [jid, ''] : [null, `${t} is not one of your WhatsApp contacts: use a name you saved.`];
    }
    const want = t.replace(/^@+/, '').toLowerCase();
    const all = [...people].map(([id, name]) => ({ id, name }));
    let hits = all.filter((p) => p.name.toLowerCase() === want);
    if (!hits.length) hits = all.filter((p) => want && p.name.toLowerCase().includes(want));
    if (!hits.length) return [null, `Nobody in your WhatsApp contacts is called "${t}".`];
    return pickUser(
      t,
      hits.map((p) => ({
        id: p.id,
        ref: aliasOf(p.id),
        name: p.name,
        handle: '',
        title: '',
      })),
      prefer,
    );
  }

  userByEmail(_email: string): Promise<[string | null, string]> {
    return Promise.resolve([null, 'WhatsApp does not look people up by email: use a name you saved, or a number.']);
  }

  // The people with access here, named for the hub's list; it never writes to them first, so nobody else.
  colleagues(): Person[] {
    const self = this.selfChats();
    return this.ctx.policy
      .accessList()
      .filter((u) => u.includes('@') && !self.has(u))
      .map((u) => ({ id: u, name: this.who(u), avatar: '' }));
  }

  // The owner's self chat (a placeholder no send is allowed to before they linked their phone).
  dmOwner(): string {
    return this.meta.owner || UNLINKED;
  }

  // The 1:1 chat of one of the owner's contacts, opened for OPENED_MS: the companion calls this only for a message the
  // owner told it to send (posts.send), so it is the one way it ever writes to someone who has not called it.
  openDm(uid: string): Promise<string> {
    const chat = String(uid);
    if (!this.personChat(chat) || !this.people().has(chat)) {
      return Promise.reject(new Error(`${this.ctx.name} writes on WhatsApp only to people in your contacts`));
    }
    this.meta.opened[chat] = now();
    this.dirty.add('meta');
    this.flush(true);
    return Promise.resolve(chat);
  }

  // Only the self chat: a chat with another person is the owner's, not a private chat with the companion.
  isDm(channel: string): boolean {
    return this.selfChats().has(String(channel));
  }

  channels(): Channel[] {
    return []; // the hub offers no WhatsApp chats to post to
  }

  forgetChannels(): void {
    this.groups.at = 0;
  }

  async refreshGroups(): Promise<void> {
    try {
      const got = await this.call('GET', '/user/my/groups');
      this.groups.names = Object.fromEntries(
        arr(got['data']).map((g) => [str(g['JID'] ?? g['jid']), str(g['Name'] ?? g['name'] ?? '')]),
      );
    } catch (error) {
      this.log.warn('whatsapp: groups unavailable:', error instanceof Error ? error.message : error);
    }
  }

  // A group's subject ('' for a person's chat, or when unknown); the list is re-read hourly in the background.
  channelName(channel: string): string {
    if (!String(channel).endsWith(GROUP_JID)) return '';
    if (now() - this.groups.at > HOUR_MS) {
      this.groups.at = now();
      background.later(this.log, 'whatsapp groups', () => this.refreshGroups());
    }
    return this.groups.names[String(channel)] ?? '';
  }

  channelRef(channel: string): string {
    return `#${this.channelName(channel) || channel}`;
  }

  // Where a person's 1:1 chat is, as the owner reads it: 'in your WhatsApp chat with Alex (+491700000002)'; '' for
  // any other.
  via(channel: string): string {
    return this.personChat(String(channel)) ? `in your ${this.APP} chat with ${this.who(channel)}` : '';
  }

  botIn(): boolean {
    return true; // the owner's account is in every chat the owner can call it from
  }

  link(): string {
    return ''; // WhatsApp has no links to messages
  }

  permalink(): string {
    return '';
  }

  messageAt(): null {
    return null; // WhatsApp has no links to messages
  }

  // --- threads ----------------------------------------------------------------------------------------------------

  // A call starts a reply chain whose root is the call itself.
  threadFor(channel: string, ts: string): Promise<string> {
    const e = this.entry(String(channel), ts);
    return Promise.resolve(e ? e.thread || ts : String(ts));
  }

  // A head message (only where maySend allows it: the self chat); its ts is the thread.
  async startThread(
    channel: string,
    _title: string,
    text: string,
    opts: Omit<PostOptions, 'broadcast' | 'noteBelow' | 'previews'> = {},
  ): Promise<[string | null, string | null]> {
    const ts = await this.post(channel, null, text, opts);
    return ts ? [ts, ts] : [null, null];
  }

  // --- sending ----------------------------------------------------------------------------------------------------

  // '' when the companion may write in `chat`, else why not: the owner's self chat always, any other chat only within
  // CALL_WINDOW_MS of the owner calling it there, or a 1:1 chat within CALL_WINDOW_MS of its person's call while they
  // still have access, or within COMMAND_REPLY_MS of the owner's /allow or /deny there, or within OPENED_MS of openDm
  // (a message the owner asked for). The one rule on where the owner's account writes.
  maySend(chat: string): string {
    if (this.selfChats().has(chat)) return '';
    if (now() - Number(this.meta.calls[chat] ?? 0) < CALL_WINDOW_MS) return '';
    const guest = this.meta.guests[chat];
    if (
      this.personChat(chat) &&
      guest &&
      now() - Number(guest.at || 0) < CALL_WINDOW_MS &&
      this.ctx.policy.hasAccess(guest.who)
    )
      return '';
    if (this.personChat(chat) && now() - Number(this.meta.commands[chat] ?? 0) < COMMAND_REPLY_MS) return ''; // its answer
    if (this.personChat(chat) && now() - Number(this.meta.opened[chat] ?? 0) < OPENED_MS) return ''; // the owner's message
    return `not sent: on WhatsApp ${this.ctx.name} writes only in a chat you called it from`;
  }

  // Wait so that one chat gets a message at most every PER_CHAT_GAP_MS, all chats PER_MINUTE a minute.
  private async pace(chat: string): Promise<void> {
    const t = now();
    const recent = this.minute.filter((m) => t - m < MINUTE_MS);
    let wait = Math.max(0, (this.paced.get(chat) ?? 0) + PER_CHAT_GAP_MS - t);
    if (recent.length >= PER_MINUTE) wait = Math.max(wait, (recent[0] ?? t) + MINUTE_MS - t);
    if (wait) await this.sleep(wait);
    this.paced.set(chat, now());
    this.minute = [...recent, now()];
  }

  // Run fn alone among sends: its message id is recorded before the next send, or an echo's check, goes on.
  private alone<R>(fn: () => Promise<R>): Promise<R> {
    const run = this.sending.then(fn, fn);
    this.sending = run.catch(() => undefined);
    return run;
  }

  // The only caller of GOWA's send and change routes: asks maySend (and whether WhatsApp lets it send at all) first,
  // paces, and records a sent message's id before an echo of it can be taken for a call. -> GOWA's results, or null
  // (why: lastError()).
  private async send(
    route: string,
    chat: string,
    body: Json,
    files: Files | null = null,
    msg = '',
  ): Promise<Results | null> {
    const why = this.maySend(chat) || (await this.blocked());
    if (why) {
      this.failedWhy = why;
      this.log.info('whatsapp:', why, chat);
      return null;
    }
    return this.alone(async () => {
      await this.pace(chat);
      let got: Results;
      try {
        got = await this.call('POST', route, { body, ...(files ? { files } : {}), ids: { id: msg } });
      } catch (error) {
        this.failedWhy = errorText(error);
        this.log.warn('whatsapp send failed:', this.failedWhy);
        return null;
      }
      const mid = str(got['message_id']);
      if (route.startsWith('/send/') && mid) this.remember(this.sent, mid);
      this.failedWhy = '';
      return got;
    });
  }

  // Log a message it sent; -> its ts. upload: its media type ('image', 'video', 'document').
  private sentEntry(chat: string, thread: string | null, got: Results, text: string, upload = ''): string {
    const ts = this.mint();
    this.logAdd(chat, {
      ts,
      id: str(got['message_id']) || ts,
      thread: thread ?? '',
      user: this.botUser(),
      name: writer(this.ctx),
      me: true,
      text,
      at: now(),
      upload,
    });
    return ts;
  }

  // What a message in `thread` quotes: the latest call there, the one it answers (a follow-up by a reply is a call of
  // its own), else the thread's root.
  private reply(chat: string, thread: string | null): Json {
    const call = thread
      ? (this.logs.get(chat) ?? []).findLast((e) => !e.me && (e.ts === thread || e.thread === thread))
      : undefined;
    const wid = call ? String(call.id) : this.waId(chat, thread);
    return wid ? { reply_message_id: wid } : {};
  }

  // Send rendered text, signed, as at most fmt.MESSAGES messages quoting the thread's call; longer: its start, then the
  // whole of it as a file. -> the first message's ts.
  private async postBody(chat: string, thread: string | null, body: string): Promise<string | null> {
    const text = fmt.signature(writer(this.ctx)) + body;
    const parts = fmt.pieces(text);
    if (!parts.length) return this.asFile(chat, thread, body);
    let first: string | null = null;
    let sent = 0;
    for (const part of parts) {
      const got = await this.send('/send/message', chat, { phone: chat, message: part, ...this.reply(chat, thread) });
      if (got === null) break;
      const ts = this.sentEntry(chat, thread, got, part);
      first ??= ts;
      sent += 1;
    }
    if (first && sent < parts.length) this.failedWhy = partly(sent, parts.length, this.failedWhy); // never sent again
    this.flush();
    if (first) this.changed(chat, thread ?? first);
    return first;
  }

  // A text too long for fmt.MESSAGES messages: its first part, then all of it as answer.md.
  private async asFile(chat: string, thread: string | null, body: string): Promise<string | null> {
    const start = fmt.pieces(body.slice(0, fmt.LIMIT - 200))[0] ?? '';
    const first = await this.postBody(chat, thread, `${start}\n\n_(the whole answer is in the file)_`);
    if (first) {
      const folder = join(this.ctx.files, 'whatsapp');
      edge.sync(fs.mkdir(folder, { recursive: true }));
      const path = join(folder, `answer-${first.replace('.', '')}.md`);
      edge.sync(fs.writeFile(path, body, 'utf8'));
      await this.sendFile(chat, thread, path, `${fmt.signature(writer(this.ctx))}The whole answer`);
    }
    return first;
  }

  // -> the ts of its first message, or null. WhatsApp has no buttons: in the self chat they become one line pointing
  // to the hub, elsewhere nothing. broadcast, noteBelow and previews mean nothing here. A call's status message becomes
  // the answer when it fits (one message, not two); else it says DONE once the answer is out.
  async post(channel: string, thread: string | null, text: string, opts: PostOptions = {}): Promise<string | null> {
    const chat = String(channel);
    this.noStatusDue(chat, thread);
    let body = fmt.render(opts.md ?? text, opts.note ?? null);
    if (opts.buttons?.length && this.selfChats().has(chat)) body += `\n\n${HUB_LINE}`;
    const ts = (await this.intoStatus(chat, thread, body)) ?? (await this.postBody(chat, thread, body));
    if (ts) await this.statusDone(chat, thread);
    return ts;
  }

  // A small line (thinking, progress): in the self chat as it is; for a call anywhere else, its one status message
  // (statusMessage): a person's at once, the owner's only once its answer takes over STATUS_DELAY_MS (the ts handed back
  // stands for it meanwhile, `due`); elsewhere nothing, so the owner's account posts no status chatter.
  async noteOnly(channel: string, thread: string | null, line: string): Promise<string | null> {
    if (this.selfChats().has(channel)) return this.postBody(channel, thread, fmt.render('', line));
    this.failedWhy = '';
    const e = thread ? this.callEntry(channel, thread) : undefined;
    if (!e || !thread) return null;
    if (e.user !== this.meta.owner || this.statusOf(channel, thread)) return this.statusMessage(channel, thread);
    let ts = [...this.due].find(([, d]) => d.chat === channel && d.thread === thread)?.[0] ?? '';
    if (!ts) {
      ts = this.mint();
      this.due.set(ts, { chat: channel, thread, state: 'due' });
      while (this.due.size > LOG_CHATS) this.due.delete(this.due.keys().next().value ?? '');
      this.schedule(STATUS_DELAY_MS, (arg) => this.statusDue(arg), ts);
    }
    return ts;
  }

  // A call outside the self chat gets 👀 and one status message, edited as the work goes on, in these words only: how
  // long, never what (no step, no file, nothing of the owner's side such as approvals or pauses), so it shows nothing
  // of the owner talking to the companion privately. It says DONE when the answer comes or the turn ends with nothing
  // for the owner, IN_T3 when the owner took their own call over in T3 (a person's says DONE: nothing of the owner's
  // side shows). The owner's own call shows it only when the answer is slow: a quick one gets 👀 and the answer alone.

  // STATUS_DELAY_MS after the owner's call: its status message, unless the answer came or the turn ended.
  async statusDue(ts: string): Promise<void> {
    const d = this.due.get(ts);
    if (d?.state !== 'due') return;
    d.state = moveStatusDue(d.state, { type: 'send' });
    await this.statusMessage(d.chat, d.thread);
  }

  // The call `ts` outside the self chat: the owner's (by the trigger or a quote), or the person's with access in their
  // 1:1 chat.
  private callEntry(chat: string, ts: string): Entry | undefined {
    const e = this.entry(chat, ts);
    if (!e || e.me || this.selfChats().has(chat)) return undefined;
    const who = this.meta.guests[chat]?.who;
    return e.user === this.meta.owner || (this.personChat(chat) && e.user === who) ? e : undefined;
  }

  private statusWord(since: number): string {
    const n = Math.floor((now() - since) / MINUTE_MS);
    return n < 1 ? 'Thinking…' : n < 3 ? 'Working on it…' : `Still working… (${n} min)`;
  }

  // The status message of the call `thread` in this chat, if it has one.
  private statusOf(chat: string, thread: string | null): Entry | undefined {
    return this.logs.get(chat)?.find((e) => isStatus(e) && e.thread === thread);
  }

  // The ts of the call's status message, sent now if it has none yet (one per call).
  private async statusMessage(chat: string, thread: string, word = this.statusWord(now())): Promise<string | null> {
    const had = this.statusOf(chat, thread);
    if (had) return had.ts;
    const ts = await this.postBody(chat, thread, word);
    const e = ts ? this.entry(chat, ts) : undefined;
    if (e) {
      Object.assign(e, { call: 'working', word, shown: now() });
      this.dirty.add(chat);
    }
    return ts;
  }

  // Edit a working status message to `word`: at most every STATUS_GAP_MS, unless atOnce.
  private async setStatus(chat: string, e: Entry, word: string, atOnce = false): Promise<void> {
    if (e.call !== 'working' || e.word === word || (!atOnce && now() - Number(e.shown) < STATUS_GAP_MS)) return;
    await this.editStatus(chat, e, word);
  }

  // A working status message's last word, at once; it is never edited again.
  private async endStatus(
    chat: string,
    e: Entry,
    end: Extract<CallStatusEvent['type'], 'finish' | 'to_t3'>,
  ): Promise<void> {
    if (e.call !== 'working') return;
    if (await this.editStatus(chat, e, END_WORD[end])) e.call = moveCallStatus(e.call, { type: end });
  }

  // The status message says `word` (in WhatsApp too while it still allows the edit); false when WhatsApp refused it.
  private async editStatus(chat: string, e: Entry, word: string): Promise<boolean> {
    const t = now();
    if (t - Number(e.at) < STATUS_EDITABLE_MS) {
      const message = fmt.signature(writer(this.ctx)) + word;
      if ((await this.send('/message/{id}/update', chat, { phone: chat, message }, null, e.id)) === null) return false;
      e.text = message;
    }
    Object.assign(e, { word, shown: t });
    this.dirty.add(chat);
    return true;
  }

  // An answer to a call is on its way, or its turn ended: a status message still due is never sent.
  private statusOff(d: Due | undefined): void {
    if (d && canState(STATUS_DUE, d.state, { type: 'call_off' })) {
      d.state = moveStatusDue(d.state, { type: 'call_off' });
    }
  }

  private noStatusDue(chat: string, thread: string | null): void {
    for (const d of this.due.values()) if (d.chat === chat && d.thread === thread) this.statusOff(d);
  }

  // The answer to a call went out: its status message says DONE.
  private async statusDone(chat: string, thread: string | null): Promise<void> {
    if (!thread || this.selfChats().has(chat)) return;
    const e = this.statusOf(chat, thread);
    if (e) await this.endStatus(chat, e, 'finish');
  }

  // The call's status message edited into the answer, when the answer fits one message and WhatsApp still allows the
  // edit -> its ts; it is a plain message from then on (a later turn gets a status message of its own).
  private async intoStatus(chat: string, thread: string | null, body: string): Promise<string | null> {
    const e = thread && !this.selfChats().has(chat) ? this.statusOf(chat, thread) : undefined;
    const message = fmt.signature(writer(this.ctx)) + body;
    if (e?.call !== 'working' || message.length > fmt.LIMIT || now() - Number(e.at) >= STATUS_EDITABLE_MS) return null;
    if ((await this.send('/message/{id}/update', chat, { phone: chat, message }, null, e.id)) === null) return null;
    e.call = moveCallStatus(e.call, { type: 'answer' });
    e.text = message.slice(0, LOG_TEXT);
    this.dirty.add(chat);
    this.changed(chat, thread ?? e.ts);
    return e.ts;
  }

  // The status message a thinking line's ts stands for (one still due has none yet), following it to the one that
  // took over when it could no longer be edited.
  private statusAt(channel: string, ts: string): Entry | undefined {
    const d = this.due.get(ts);
    let e = d ? this.statusOf(channel, d.thread) : this.entry(channel, ts);
    for (let hops = 0; e?.moved && hops < 10; hops++) e = this.entry(channel, e.moved);
    return e && isStatus(e) ? e : undefined;
  }

  // A call's status message saying what is happening in words that hold nothing private (a turn waiting out the
  // usage limit): edited at once while WhatsApp allows it, else sent anew, the new one standing for the call.
  private async statusSays(channel: string, ts: string, word: string): Promise<void> {
    const d = this.due.get(ts);
    const e = this.statusAt(channel, ts);
    if (!e) {
      if (d) await this.statusMessage(channel, d.thread, word);
      return;
    }
    if (e.call !== 'working' || e.word === word) return;
    if (now() - Number(e.at) < STATUS_EDITABLE_MS) {
      await this.setStatus(channel, e, word, true);
      return;
    }
    const sent = await this.postBody(channel, e.thread || null, word);
    const fresh = sent ? this.entry(channel, sent) : undefined;
    if (!fresh) return;
    Object.assign(fresh, { call: 'working', word, shown: now() });
    e.call = moveCallStatus(e.call, { type: 'move' });
    e.moved = fresh.ts;
    this.dirty.add(channel);
  }

  // A turn's thinking line closes: in the self chat as it says; a call's status message says DONE, or IN_T3 for the
  // owner's own call taken over in T3 (one still due is never sent), unless the turn waits for the owner (it then
  // keeps saying how long, as if still working).
  async endLine(
    channel: string,
    ts: string,
    text: string,
    note: string,
    waiting: boolean,
    inT3: boolean,
  ): Promise<void> {
    const e = this.statusAt(channel, ts);
    const d = this.due.get(ts);
    if (!waiting) this.statusOff(d);
    if (e) {
      const owners = this.callEntry(channel, e.thread)?.user === this.meta.owner;
      if (!waiting) await this.endStatus(channel, e, inT3 && owners ? 'to_t3' : 'finish');
    } else if (!d) await this.update(channel, ts, text, { note });
  }

  // Its own message `ts` in `channel` (the log entry), or why it may not be changed.
  private own(channel: string, ts: string, where: 'self chat' | 'anywhere'): Entry | string {
    const e = this.entry(channel, ts);
    if (!e || !e.me) return `not changed: on WhatsApp ${this.ctx.name} changes only its own messages`;
    if (where === 'self chat' && !this.selfChats().has(channel))
      return `not changed: on WhatsApp ${this.ctx.name} edits only in your self chat`;
    return e;
  }

  // Edit one of its own messages in the self chat (WhatsApp allows it for about 15 minutes); a call's status message
  // only to say how long it has been working (setStatus), whatever the text.
  async update(
    channel: string,
    ts: string,
    text: string,
    opts: Omit<PostOptions, 'broadcast' | 'noteBelow' | 'previews'> = {},
  ): Promise<boolean> {
    const status = this.statusAt(channel, ts);
    if (opts.aloud && (status || this.due.has(ts))) await this.statusSays(channel, ts, opts.aloud);
    else if (status) await this.setStatus(channel, status, this.statusWord(Number(status.at)));
    if (status || this.due.has(ts)) return true;
    const e = this.own(channel, ts, 'self chat');
    if (typeof e === 'string') {
      this.failedWhy = e;
      return false;
    }
    const body = fmt.render(opts.md ?? text, opts.note ?? null) + (opts.buttons?.length ? `\n\n${HUB_LINE}` : '');
    const message = (fmt.signature(writer(this.ctx)) + body).slice(0, fmt.LIMIT);
    if ((await this.send('/message/{id}/update', channel, { phone: channel, message }, null, e.id)) === null)
      return false;
    e.text = message.slice(0, LOG_TEXT);
    this.dirty.add(channel);
    this.changed(channel, e.thread || ts);
    return true;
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

  // A reaction (Slack shortcode name) on a message of the self chat, and 👀 on a call anywhere else (it read it, never
  // taken back); nothing else outside the self chat.
  async react(channel: string, ts: string, emoji: string, remove = false): Promise<void> {
    const e = this.entry(channel, ts);
    const sign = EMOJI[emoji.replace(/^:+|:+$/g, '')] ?? '';
    const seen = sign === EMOJI['eyes'] && !remove && this.callEntry(channel, ts) !== undefined; // it stays
    if (!e || !sign || !(this.selfChats().has(channel) || seen)) return;
    await this.send('/message/{id}/reaction', channel, { phone: channel, emoji: remove ? '' : sign }, null, e.id);
  }

  // Delete one of its own messages for everyone; false when refused.
  async delete(channel: string, ts: string): Promise<boolean> {
    const e = this.own(channel, ts, 'anywhere');
    if (typeof e === 'string') {
      this.failedWhy = e;
      return false;
    }
    return (await this.send('/message/{id}/revoke', channel, { phone: channel }, null, e.id)) !== null;
  }

  // One file (images and videos as such, anything else as a document) with its caption; -> its ts.
  private async sendFile(chat: string, thread: string | null, path: string, caption: string): Promise<string | null> {
    const ext = extname(path).toLowerCase();
    const [kind, route] = ['.png', '.jpg', '.jpeg'].includes(ext)
      ? ['image', '/send/image']
      : ext === '.mp4'
        ? ['video', '/send/video']
        : ['document', '/send/file'];
    const field = kind === 'document' ? 'file' : kind;
    let data: Uint8Array;
    try {
      if (statSync(path).size > OUTBOX_FILE_MAX) {
        this.log.warn(`whatsapp: file too big to send (${OUTBOX_FILE_MAX_MB} MB):`, basename(path));
        return null;
      }
      data = new Uint8Array(readFileSync(path));
    } catch (error) {
      this.log.warn('whatsapp: file unreadable:', basename(path), error instanceof Error ? error.message : error);
      return null;
    }
    const body = { phone: chat, caption, ...this.reply(chat, thread) };
    const got = await this.send(route, chat, body, { [field]: [basename(path), data] });
    return got !== null ? this.sentEntry(chat, thread, got, caption, kind) : null;
  }

  // Send the files, the comment as the first one's caption (a message before them when too long). -> the ts of the
  // message carrying the comment; throws when WhatsApp took nothing. `find` is moot: GOWA answers with the id.
  async upload(
    channel: string,
    thread: string | null,
    paths: string[],
    comment: string | null = null,
  ): Promise<string | null> {
    let first: string | null = null;
    await this.statusDone(String(channel), thread);
    const signedComment = comment ? fmt.signature(writer(this.ctx)) + fmt.render(comment) : '';
    let caption = comment ? fmt.caption(signedComment) : null;
    if (comment && caption === null) first = await this.post(channel, thread, comment, { md: comment });
    for (const path of paths) {
      const ts = await this.sendFile(
        channel,
        thread,
        path,
        caption ?? fmt.signature(writer(this.ctx)) + basename(path),
      );
      caption = null;
      first ??= ts;
    }
    // like Slack's API errors: the caller must not report it as sent
    if (first === null) throw new Error(this.failedWhy || "WhatsApp didn't take the files");
    this.flush();
    this.changed(channel, thread ?? first);
    return first;
  }

  // Replace the caption of one of its files in the self chat. Throws when refused.
  async updateCaption(channel: string, ts: string, md: string): Promise<void> {
    const e = this.own(channel, ts, 'self chat');
    if (typeof e === 'string') throw new Error(e);
    const message = (fmt.signature(writer(this.ctx)) + fmt.render(md)).slice(0, fmt.CAPTION);
    const body = { phone: channel, message, media_type: e.upload || 'image' };
    if ((await this.send('/message/{id}/update', channel, body, null, e.id)) === null) throw new Error(this.failedWhy);
    e.text = message;
    this.dirty.add(channel);
    this.changed(channel, e.thread || ts);
  }

  // The newest of its file messages in this chat after `since` (a ts, or a time in epoch ms: a ts is in seconds here).
  findUpload(channel: string, since: string | number): Promise<string | null> {
    const after = typeof since === 'number' ? since / 1000 : Number(since || 0);
    const newer = (this.logs.get(String(channel)) ?? []).filter((e) => e.upload && Number(e.ts) > after);
    return Promise.resolve(newer.length ? newer.reduce((a, b) => (Number(b.ts) > Number(a.ts) ? b : a)).ts : null);
  }

  // [path here, ''] of one file of a message, saved under ctx.files/<folder> (once: a message read again keeps its copy),
  // else ['', why not].
  async fetchFile(file: Json, folder: string): Promise<[string, string]> {
    const key = `${folder}/${str(file['wa_id'])}/${str(file['kind'])}`;
    const had = this.saved.get(key);
    if (had && existsSync(had)) return [had, ''];
    const size = Number(file['size'] || 0);
    if (size > OUTBOX_FILE_MAX)
      return ['', `it is ${Math.ceil(size / 1024 / 1024)} MB, over the ${OUTBOX_FILE_MAX_MB} MB it downloads`];
    let data: Uint8Array;
    let served: string;
    try {
      const got = await this.call('GET', '/message/{id}/download', {
        query: { phone: str(file['chat']) },
        ids: { id: str(file['wa_id']) },
      });
      served = str(got['file_path']).replace(/^\/+/, '');
      data = await this.staticFile(`/${served.split('/').map(encodeURIComponent).join('/')}`);
    } catch (error) {
      if (!(error instanceof WhatsAppError)) throw error;
      return ['', `couldn't download it: ${error.message}`];
    }
    const dest = join(this.ctx.files, folder);
    edge.sync(fs.mkdir(dest, { recursive: true }));
    let fname = (str(file['name']) || str(file['wa_id'])).replace(/[^\p{L}\p{N}_.-]+/gu, '_').slice(0, 80);
    // a file named before its kind was known (a replied-to message) takes the extension GOWA saved it with
    if (!extname(fname))
      fname += extname(served)
        .replace(/[^\p{L}\p{N}.]+/gu, '')
        .slice(0, 10);
    const ext = extname(fname);
    const stem = ext ? fname.slice(0, -ext.length) : fname;
    let path = join(dest, fname);
    for (let n = 2; existsSync(path); n++) path = join(dest, `${stem}_${n}${ext}`);
    edge.sync(fs.writeReadable(path, data));
    this.saved.set(key, path);
    if (this.saved.size > IDS_MAX) this.saved.delete(this.saved.keys().next().value ?? '');
    return [path, ''];
  }

  fetchRef(): Promise<[string, string]> {
    return Promise.resolve([
      '',
      "WhatsApp can't give a file by its id: only the files of the message it was called on",
    ]);
  }

  // Save a call's files under ctx.files/<folder>; -> the paths as the agent sees them.
  async download(files: readonly Json[], folder: string): Promise<string[]> {
    const out: string[] = [];
    for (const f of files) {
      const [p] = await this.fetchFile(f, folder);
      if (p) out.push(`${this.ctx.agentFiles}/${folder}/${basename(p)}`);
    }
    return out;
  }

  // --- history ----------------------------------------------------------------------------------------------------

  private threadMessage(e: Entry): ThreadMessage {
    const raw = str(e.text);
    const me = Boolean(e.me);
    return {
      ts: String(e.ts),
      user: String(e.user),
      name: me ? e.name || this.ctx.name : e.name || this.name(e.user), // its own: whoever wrote it there
      text: me ? raw.trim() : this.ask(raw),
      raw_text: raw,
      files: [...(e.files ?? [])],
      bot: me, // its own messages are the account's, but not the owner's words
      me,
      mentioned: Boolean(e.mentioned),
      edited: Boolean(e.edited),
      deleted: false,
      notice: false,
      native: null,
    };
  }

  // The thread from its own log, its root first; null when it has nothing there.
  replies(channel: string, thread: string): Promise<ThreadMessage[] | null> {
    const entries = (this.logs.get(String(channel)) ?? []).filter((e) => e.ts === thread || e.thread === thread);
    const out = entries.sort((a, b) => Number(a.ts) - Number(b.ts)).map((e) => this.threadMessage(e));
    return Promise.resolve(out.length ? out : null);
  }

  // The messages just before a new call, from GOWA's store, people's names and all: read for this turn only, never
  // kept.
  private leadUp(channel: string, call: Entry): Promise<ThreadMessage[]> {
    const { span, read } = lookback(this.contextKind(channel));
    // the message the call replies to comes once, marked, just before the call (withReplied)
    const skip = new Set(call.replied ? [call.replied.id] : []);
    return this.storedBefore(channel, call, call.at - span, read, skip);
  }

  // The chat's newest `limit` messages in GOWA's store; [] when GOWA doesn't answer (logged with `what`).
  private async stored(channel: string, limit: number, what: string): Promise<Json[]> {
    try {
      return arr(
        (await this.call('GET', '/chat/{chat}/messages', { query: { limit }, ids: { chat: channel } }))['data'],
      );
    } catch (error) {
      if (!(error instanceof WhatsAppError)) throw error;
      this.log.warn(`whatsapp: no ${what}:`, error.message);
      return [];
    }
  }

  // One message of GOWA's store, its media as files for fetchFile(): read for this turn only, never kept.
  private fromStore(channel: string, m: Json): ThreadMessage {
    const mid = str(m['id']);
    const raw = str(m['content']);
    const mine = this.sent.includes(mid);
    const user = m['is_from_me'] ? this.meta.owner : this.bare(str(m['sender_jid']));
    // in the self chat each of the owner's messages is a call of its own, never the start of this one
    const called = this.seen.includes(mid) || (this.selfChats().has(channel) && Boolean(m['is_from_me']));
    return {
      ts: (until(m['timestamp']) / 1000).toFixed(6), // a ts is in seconds (see mint())
      user,
      name: mine ? this.ctx.name : str(m['sender_display_name']) || this.name(user),
      text: mine ? raw : this.ask(raw),
      raw_text: raw,
      files: this.storedFiles(m, channel),
      bot: mine,
      me: mine,
      mentioned: called,
      edited: false,
      deleted: false,
      notice: false,
      native: null,
    };
  }

  // The chat's last `most` messages from `from` until the call, from GOWA's store, but for those in `skip` (ids):
  // read for this turn only, never kept.
  private async storedBefore(
    channel: string,
    call: Entry,
    from: number,
    most: number,
    skip: ReadonlySet<string> = new Set(),
  ): Promise<ThreadMessage[]> {
    const out: ThreadMessage[] = [];
    for (const m of await this.stored(channel, 30, 'lead-up for a call')) {
      const at = until(m['timestamp']);
      const mid = str(m['id']);
      if (mid === call.id || skip.has(mid) || !(from <= at && at < call.at)) continue;
      out.push(this.fromStore(channel, m));
    }
    return out.sort((a, b) => Number(a.ts) - Number(b.ts)).slice(-most);
  }

  // The thread from its own log; for a new call, the call and the few messages before it (GOWA's store); for a call
  // by a reply to its own message, that message too (withQuoted); for one by a reply to someone else's message, that
  // message (withReplied). since: a ts; only messages from it on (and the message replied to).
  async threadMessages(
    channel: string,
    thread: string,
    triggerTs: string,
    since: string | null = null,
  ): Promise<ThreadMessage[]> {
    const chat = String(channel);
    const root = String(thread || '');
    const call = this.entry(chat, triggerTs);
    let msgs: ThreadMessage[];
    if (root && root !== triggerTs) msgs = (await this.replies(chat, root)) ?? [];
    else msgs = call ? [...(await this.leadUp(chat, call)), this.threadMessage(call)] : [];
    if (call?.quoted && !call.me) msgs = await this.withQuoted(chat, call, msgs);
    if (call?.replied && !call.me) msgs = await this.withReplied(chat, call, call.replied, msgs);
    return since ? msgs.filter((m) => m.quoted === true || m.replied === true || Number(m.ts) >= Number(since)) : msgs;
  }

  // A call by a WhatsApp reply to someone else's message: that message, marked, just before the call, with its media.
  // From GOWA's store; else as the reply carried it (no time, and its media only if a download finds some).
  private async withReplied(chat: string, call: Entry, r: Replied, msgs: ThreadMessage[]): Promise<ThreadMessage[]> {
    const page = await this.stored(chat, CONTEXT['other-reply'].read, 'message a call replies to');
    const found = page.find((m) => str(m['id']) === r.id);
    const user = this.bare(r.from) || r.from;
    // the name WhatsApp shows for them, from another of their messages there
    const shown = page.find((m) => this.bare(str(m['sender_jid'])) === user && m['sender_display_name']);
    const replied: ThreadMessage = found
      ? this.fromStore(chat, found)
      : {
          ts: '0',
          user,
          name: str(shown?.['sender_display_name']) || this.name(user),
          text: this.ask(r.text),
          raw_text: r.text,
          files: [{ wa_id: r.id, chat, name: `replied_${r.id.slice(0, 12)}`, kind: '', probe: true }],
          bot: false,
          me: false,
          mentioned: false,
          edited: false,
          deleted: false,
          notice: false,
          native: null,
        };
    const rest = msgs.filter((m) => m.ts !== call.ts);
    const said = msgs.find((m) => m.ts === call.ts) ?? this.threadMessage(call);
    return [...rest, { ...replied, replied: true }, said];
  }

  // A call by a WhatsApp reply to its own message: the thread, then the chat's messages since its last message there
  // (at most the context table's own-reply row, people's names and all, from GOWA's store), then the message replied to, marked, then the
  // call. What others wrote is context for this turn only, never kept.
  private async withQuoted(chat: string, call: Entry, msgs: ThreadMessage[]): Promise<ThreadMessage[]> {
    const log = this.logs.get(chat) ?? [];
    const quoted = log.find((e) => e.id === call.quoted && e.me);
    const lastOwn = Math.max(0, ...log.filter((e) => e.me && e.at < call.at).map((e) => Number(e.at)));
    const thread = new Set(log.filter((e) => msgs.some((m) => m.ts === e.ts)).map((e) => String(e.id)));
    const around = (await this.storedBefore(chat, call, lastOwn, CONTEXT['own-reply'].read, thread)).filter(
      (m) => !m.me,
    );
    const rest = msgs.filter((m) => m.ts !== call.ts && m.ts !== quoted?.ts);
    const said = msgs.find((m) => m.ts === call.ts) ?? this.threadMessage(call);
    return [...rest, ...around, ...(quoted ? [{ ...this.threadMessage(quoted), quoted: true }] : []), said];
  }

  keep(): void {}

  async renameThread(): Promise<void> {}

  sentAt(msg: ThreadMessage): number {
    return Math.round(Number(msg.ts) * 1000); // minted from the time it came or went, in seconds
  }

  // Messages -> ['[Oct 28 12:30] Name: text' lines, downloaded file paths], skipping its own but the one a call replies
  // to. Each file is either attached or said plainly not to be, with why.
  async transcript(msgs: readonly ThreadMessage[], folder: string | null = null): Promise<[string[], string[]]> {
    const lines: string[] = [];
    const files: string[] = [];
    for (const m of msgs) {
      if (m.me && !m.quoted && !m.replied) continue;
      const name = agentName(m.name);
      const who = m.quoted
        ? `${name} (your own earlier message; the new message is a reply to it)`
        : m.replied
          ? `${name} (the message the new message replies to)`
          : name;
      const said = this.mentionsNamed(
        (m.quoted || m.me ? m.raw_text.replace(fmt.signature(m.name), '') : m.raw_text).trim(),
      );
      const at = Number(m.ts) ? say(this.sentAt(m), 'stamp') : 'earlier';
      lines.push(`[${at}] ${who}:${said ? ` ${said}` : ''}`);
      if (!folder) continue;
      const got: string[] = [];
      for (const f of m.files) {
        const word = MEDIA[str(f['kind'])]?.[1] ?? 'attachment';
        const [path, why] = await this.fetchFile(f, folder);
        if (path) {
          files.push(`${this.ctx.agentFiles}/${folder}/${basename(path)}`);
          got.push(`${basename(path)} (${word})`);
        } else if (!(f['probe'] && why.includes(NO_MEDIA))) {
          const whose = m.replied ? 'replied-to ' : '';
          const reason = why.replace(/^couldn't download it: /, '');
          lines.push(`    not attached: the ${whose}${word} could not be downloaded: ${reason}`);
        }
      }
      if (got.length) lines.push(`    attached: ${got.join(', ')}`);
    }
    return [lines, files];
  }

  // --- linking the owner's phone (the hub's ask) ------------------------------------------------------------------

  // The hub's "Link your phone": a QR code to scan, or with `phone` (international digits) a code to type on the
  // phone, written for the hub (ChannelStore.whatsappLink) and renewed until the phone is linked or linkForMs has
  // passed; then the file goes. A newer ask takes over from this one.
  async linkDevice(phone = ''): Promise<void> {
    this.linking.gen += 1;
    const gen = this.linking.gen;
    const end = now() + this.linkForMs;
    this.linking.until = end;
    try {
      await this.ensureDevice();
      if (phone) {
        const got = await this.call('POST', '/devices/{device}/login/code', {
          body: { phone: phone.replace(/\D/g, '') },
        });
        this.comp.whatsappLink({ state: 'code', code: str(got['pair_code']), expires: end });
      }
      let renew = 0;
      while (this.linking.gen === gen && now() < end && !this.stopped) {
        await this.refresh();
        if (this.paired()) break;
        if (!phone && now() >= renew) {
          const got = await this.call('GET', '/devices/{device}/login');
          const ttl = Math.max(10, Number.parseInt(str(got['qr_duration']) || '30', 10) || 30) * SECOND_MS; // GOWA's is seconds
          const png = await this.staticFile(new URL(str(got['qr_link']) || '/', 'http://x').pathname);
          const qr = `data:image/png;base64,${Buffer.from(png).toString('base64')}`;
          renew = now() + 2 * ttl - 10 * SECOND_MS; // WhatsApp's QR lasts twice GOWA's qr_duration
          this.comp.whatsappLink({ state: 'qr', qr, expires: renew });
        }
        await this.sleep(this.linkPollMs);
      }
    } catch (error) {
      if (!(error instanceof WhatsAppError)) throw error;
      if (!error.message.includes('already logged in')) {
        this.log.warn('whatsapp: linking failed:', error.message);
        this.comp.whatsappLink({ state: 'failed', error: error.message.slice(0, 300) });
        this.linking.until = 0;
        return;
      }
      await this.refresh();
    }
    if (this.linking.gen === gen) {
      this.linking.until = 0;
      this.comp.whatsappLink(null);
    }
  }
}
