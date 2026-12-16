// A fake Telegram Bot API (tests/fake_telegram.py): stands in for TelegramTransport's call(), records every call and
// answers like the real one; and builders of the updates Telegram sends.
import { TelegramError, type CallOptions } from './link.ts';
import { TelegramTransport, type Store } from './transport.ts';
import type { MakeFakeChannel } from '../testing.ts';
import type { Json } from '../contract.ts';

export const BOT_ID = 777;
export const BOT_NAME = 'companion_bot';
export const OWNER_ID = 1001;

export function user(uid = OWNER_ID, first = 'Sam', last = '', username: string | null = null, isBot = false): Json {
  return {
    id: uid,
    is_bot: isBot,
    first_name: first,
    ...(last ? { last_name: last } : {}),
    ...(username ? { username } : {}),
  };
}

export function priv(uid = OWNER_ID): Json {
  return { id: uid, type: 'private', first_name: 'Sam' };
}

export function group(
  gid = -100123456,
  title = 'Team',
  username: string | null = null,
  forum = false,
): Json & { id: number } {
  return {
    id: gid,
    type: 'supergroup',
    title,
    ...(username ? { username } : {}),
    ...(forum ? { is_forum: true } : {}),
  };
}

export type Call = [method: string, params: Json, files: CallOptions['files'] | undefined];

export class FakeTelegram {
  calls: Call[] = [];
  fail: Record<string, (TelegramError | null)[]> = {}; // raised in turn by a method's calls
  topics: boolean;
  updates: Json[] = []; // queued for getUpdates
  ids = new Map<string, number>(); // chat -> its last message id
  nextTopic = 9000;
  files: Partial<Record<string, Uint8Array>> = { F1: new TextEncoder().encode('file-bytes') };
  fileSizes: Partial<Record<string, number>> = {};
  waits: Partial<Record<string, boolean[]>> = {}; // method -> each call's wait flag (false: never sleep on flood control)
  handlers: Partial<Record<string, (p: Json) => unknown>> = {}; // a test's own answer for a method
  admins: number[] = []; // the user ids getChatAdministrators gives for any group

  constructor(topics = true) {
    this.topics = topics;
  }

  reset(): void {
    this.calls = [];
    this.fail = {};
    this.topics = true;
    this.updates = [];
    this.ids = new Map();
    this.nextTopic = 9000;
    this.files = { F1: new TextEncoder().encode('file-bytes') };
    this.fileSizes = {};
    this.waits = {};
    this.handlers = {};
    this.admins = [];
  }

  call = async (method: string, params: Json, opts: CallOptions): Promise<unknown> => {
    this.calls.push([method, params, opts.files]);
    (this.waits[method] ??= []).push(opts.wait ?? true);
    const err = this.fail[method]?.shift();
    if (err) throw err;
    return Promise.resolve(this.answer(method, params));
  };

  of(method: string): Json[] {
    return this.calls.filter(([m]) => m === method).map(([, p]) => p);
  }

  // A chat's last message id (what the bot's next send is numbered after).
  lastId(chat: number | string): number {
    return this.ids.get(String(chat)) ?? 100;
  }

  private message(chatId: unknown): Json {
    const n = this.lastId(String(chatId)) + 1;
    this.ids.set(String(chatId), n);
    return { message_id: n, chat: { id: chatId }, date: 1_700_000_000 };
  }

  private answer(method: string, p: Json): unknown {
    const own = this.handlers[method];
    if (own) return own(p);
    switch (method) {
      case 'getMe':
        return {
          id: BOT_ID,
          is_bot: true,
          first_name: 'Companion',
          username: BOT_NAME,
          has_topics_enabled: this.topics,
        };
      case 'sendMessage':
      case 'sendRichMessage':
        return this.message(p['chat_id']);
      // a sent file comes back with the file ids Telegram would give it (a photo in two sizes, the larger last)
      case 'sendPhoto': {
        const m = this.message(p['chat_id']);
        const n = String(m['message_id']);
        return { ...m, photo: [{ file_id: `small-${n}` }, { file_id: `photo-${n}` }] };
      }
      case 'sendVideo': {
        const m = this.message(p['chat_id']);
        return { ...m, video: { file_id: `video-${String(m['message_id'])}` } };
      }
      case 'sendDocument': {
        const m = this.message(p['chat_id']);
        return { ...m, document: { file_id: `doc-${String(m['message_id'])}` } };
      }
      case 'sendMediaGroup':
        return (p['media'] as { type: string }[]).map((item) => {
          const m = this.message(p['chat_id']);
          const id = `${item.type}-${String(m['message_id'])}`;
          return { ...m, [item.type]: item.type === 'photo' ? [{ file_id: id }] : { file_id: id } };
        });
      case 'answerGuestQuery':
        return { inline_message_id: `IM-${String(p['guest_query_id'])}` };
      case 'getChat': {
        const id = p['chat_id'];
        if (typeof id === 'number' && id > 0)
          return { id, type: 'private', first_name: id === OWNER_ID ? 'Sam' : `User${id}` }; // started the bot
        return true;
      }
      case 'getChatAdministrators':
        return this.admins.map((id) => ({
          status: 'administrator',
          user: { id, is_bot: false, first_name: `U${id}` },
        }));
      case 'createForumTopic':
        return { message_thread_id: this.nextTopic++, name: p['name'] };
      case 'getUpdates': {
        const ups = this.updates;
        this.updates = [];
        return ups;
      }
      case 'getFile': {
        const id = String(p['file_id']);
        return { file_id: id, file_path: `docs/${id}.bin`, file_size: this.fileSizes[id] ?? 10 };
      }
      default:
        return true;
    }
  }

  // The bytes of a getFile path (docs/<file_id>.bin).
  fetchBytes = async (path: string): Promise<Uint8Array> => {
    const id = (path.split('/').at(-1) ?? '').replace(/\.[^.]*$/, '');
    const data = this.files[id];
    if (!data) throw new Error(`HTTP Error 404: ${path}`);
    return Promise.resolve(data);
  };
}

// companion.db's store, in memory (tests/test_telegram.py FakeStore).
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

export function apiError(code: number, description: string, retryAfterMs = 0): TelegramError {
  return new TelegramError('x', code, description, retryAfterMs);
}

let seq = 1;
function next(): number {
  return seq++;
}

// An update carrying a message; `text: null` leaves the text out.
export function message(
  text: string | null = 'hello',
  opts: { chat?: Json; frm?: Json; mid?: number } & Json = {},
): Json {
  const { chat, frm, mid, ...extra } = opts;
  const m: Json = {
    message_id: mid ?? next() + 500,
    date: 1_700_000_000 + next(),
    chat: chat ?? priv(),
    from: frm ?? user(),
    ...(text === null ? {} : { text }),
    ...extra,
  };
  return { update_id: next() + 10_000, message: m };
}

// An update carrying a guest mention (Bot API 10.0): someone mentioned the bot in a chat it is not a member of.
export function guestMessage(
  text: string,
  opts: { chat?: Json; frm?: Json; qid?: string; mid?: number } & Json = {},
): Json {
  const { chat, frm, qid, mid, ...extra } = opts;
  const n = next();
  return {
    update_id: 50_000 + n,
    guest_message: {
      message_id: mid ?? 700 + n,
      date: 1_700_000_000 + n,
      chat: chat ?? group(-100777, 'Family'),
      from: frm ?? user(),
      text,
      guest_query_id: qid ?? `GQ${n}`,
      ...extra,
    },
  };
}

// An update carrying a button press.
export function callback(
  data: string,
  opts: { mid?: number; chat?: Json; frm?: Json; thread?: number; cbid?: string } = {},
): Json {
  const m: Json = { message_id: opts.mid ?? 300, chat: opts.chat ?? priv(), date: 1 };
  if (opts.thread) m['message_thread_id'] = opts.thread;
  return {
    update_id: next() + 10_000,
    callback_query: { id: opts.cbid ?? `cq${next()}`, from: opts.frm ?? user(), message: m, data },
  };
}

// An update carrying an edited message.
export function edited(mid: number, text: string, opts: { chat?: Json; frm?: Json } & Json = {}): Json {
  const { chat, frm, ...extra } = opts;
  return {
    update_id: 900 + mid,
    edited_message: {
      message_id: mid,
      date: 1,
      edit_date: 2,
      chat: chat ?? priv(),
      from: frm ?? user(),
      text,
      ...extra,
    },
  };
}

// The contract suite's Telegram: the Bot API faked, the owner's private chat with the bot.
export const fakeChannel: MakeFakeChannel = async (ctx) => {
  const api = new FakeTelegram();
  const transport = new TelegramTransport(ctx, {
    call: api.call,
    token: '123:TEST',
    groupWaitMs: 0,
    sleep: async () => {},
  });
  await transport.connect();
  return {
    transport,
    ownerChat: String(OWNER_ID),
    ownerWrites: (text) => transport.handleUpdate(message(text)),
    sent: () =>
      api.calls.filter(([m]) => m === 'sendMessage').map(([, p]) => (typeof p['text'] === 'string' ? p['text'] : '')),
  };
};
