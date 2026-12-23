// A fake Slack: the bot's WebClient and the owner's user-token client, recording what the bot sends (tests/fake_slack.py).
import { App } from '@slack/bolt';
import type { WebClient } from '@slack/web-api';
import type { Json } from '../contract.ts';
import type { MakeFakeChannel } from '../testing.ts';
import { pyStr as str } from '../../utils/json.ts';
import { SlackTransport } from './transport.ts';

export const OWNER = 'U_OWNER';
export const NAMES: Record<string, string> = { [OWNER]: 'Sam', U_ALEX: 'Alex', U_ALI: 'Ali Example' };

// Bot users and the app each belongs to: the companion's own, and an integration's.
export const COMPANION_APP = 'A_COMPANION';
export const BOT_USERS: Record<string, string> = { BCOMPANION: COMPANION_APP, U_INTEGRATION_BOT: 'A_INTEGRATION' };

type Call = Json & { channel: string };

const CHANNELS = [
  { id: 'C_RANDOM', name: 'random', is_member: true },
  { id: 'C_TECH', name: 'ask-tech', is_member: true },
  { id: 'C_ELSEWHERE', name: 'elsewhere', is_member: false },
];

// A Web API method: answers at once, as a promise (what it throws, rejected).
function answer<A extends unknown[]>(fn: (...args: A) => Json): (...args: A) => Promise<Json> {
  return (...args) => {
    try {
      return Promise.resolve(fn(...args));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  };
}

export class FakeSlack {
  token = 'xoxb-test';
  messages: Call[] = [];
  updates: Call[] = [];
  uploads: Call[] = [];
  deleted: string[] = [];
  sent: Call[] = []; // messages and uploads, in the order they went
  threads = new Map<string, Json[]>(); // `${channel} ${root ts}` -> its messages, as conversations.replies gives them
  released: string[] = []; // chats whose worktrees the agent was told to remove

  reset(): void {
    this.messages = [];
    this.updates = [];
    this.uploads = [];
    this.deleted = [];
    this.sent = [];
    this.threads = new Map();
    this.released = [];
  }

  thread(channel: string, root: string): Json[] {
    const k = `${channel} ${root}`;
    let list = this.threads.get(k);
    if (!list) {
      list = [];
      this.threads.set(k, list);
    }
    return list;
  }

  // Someone writes in a thread: it is there for conversations.replies; -> the Slack event.
  say(channel: string, root: string, ts: string, user: string, text: string, files?: Json[]): Json {
    const msg: Json = { ts, thread_ts: root, user, text, ...(files ? { files } : {}) };
    this.thread(channel, root).push(msg);
    return { ...msg, channel, channel_type: channel.startsWith('D') ? 'im' : 'channel' };
  }

  // The action ids of each message's buttons, in posting order.
  actions(): string[][] {
    return this.messages.map((m) =>
      blocksOf(m)
        .filter((b) => b['type'] === 'actions')
        .flatMap((b) => (b['elements'] as Json[]).map((e) => String(e['action_id']))),
    );
  }

  text(): string {
    return JSON.stringify([...this.messages, ...this.updates]);
  }

  chat = {
    postMessage: answer((kw: Call) => {
      this.messages.push(kw);
      this.sent.push(kw);
      const ts = `${this.messages.length}.0`;
      const root = typeof kw['thread_ts'] === 'string' ? kw['thread_ts'] : ts;
      this.thread(kw.channel, root).push({
        ts,
        thread_ts: root,
        user: 'BCOMPANION',
        bot_id: 'B_COMPANION',
        app_id: COMPANION_APP,
        text: kw['text'] ?? '',
        blocks: kw['blocks'] ?? [],
      });
      return { ok: true, ts };
    }),
    update: answer((kw: Call) => {
      this.updates.push(kw);
      for (const [k, msgs] of this.threads) {
        if (!k.startsWith(`${kw.channel} `)) continue;
        for (const m of msgs) {
          if (m['ts'] === kw['ts']) Object.assign(m, { text: kw['text'] ?? '', blocks: kw['blocks'] ?? [] });
        }
      }
      return { ok: true };
    }),
    delete: answer((kw: Call) => {
      this.deleted.push(String(kw['ts']));
      for (const [k, msgs] of this.threads) {
        if (k.startsWith(`${kw.channel} `))
          this.threads.set(
            k,
            msgs.filter((m) => m['ts'] !== kw['ts']),
          );
      }
      return { ok: true };
    }),
    getPermalink: answer(() => ({ ok: true, permalink: 'https://x.slack.com/archives/C1/p1' })),
  };

  filesUploadV2 = answer((kw: Call) => {
    this.uploads.push(kw);
    this.sent.push(kw);
    return { ok: true, files: [{ files: [{ id: `F${this.uploads.length}` }] }] };
  });

  files = {
    info: answer(({ file }: { file: string }) => {
      const n = Number(file.slice(1));
      const upload = this.uploads[n - 1];
      const channel = str(upload?.['channel_id'] ?? upload?.channel); // filesUploadV2 sends channel_id
      return { ok: true, file: { shares: { private: { [channel]: [{ ts: `${n}.5` }] } } } };
    }),
  };

  conversations = {
    open: answer(({ users }: { users: string }) => ({
      ok: true,
      channel: { id: users === OWNER ? 'D_OWNER' : `D_${users}` },
    })),
    history: answer((kw: Json) => {
      if (kw['channel'] === 'D_ALEX') throw slackError('channel_not_found'); // the owner's DM with Alex
      return { ok: true, messages: [{ text: 'head', blocks: [{ type: 'actions' }] }] };
    }),
    replies: answer((kw: Json) => ({
      ok: true,
      messages: [...(this.threads.get(`${String(kw['channel'])} ${String(kw['ts'])}`) ?? [])],
    })),
    // a member everywhere but in the owner's DM with Alex; a listed channel by its listed name
    info: answer(({ channel }: { channel: string }) => {
      if (channel === 'D_ALEX') throw slackError('channel_not_found');
      return {
        ok: true,
        channel: { name: CHANNELS.find((c) => c.id === channel)?.name ?? 'general', is_member: true },
      };
    }),
    list: answer(() => ({ ok: true, channels: CHANNELS })),
  };

  users = {
    info: answer(({ user }: { user: string }) => ({
      ok: true,
      user: {
        id: user,
        real_name: NAMES[user] ?? user,
        is_bot: user in BOT_USERS,
        profile: { image_48: `https://img/${user}.png`, ...(BOT_USERS[user] ? { api_app_id: BOT_USERS[user] } : {}) },
      },
    })),
    lookupByEmail: answer(({ email }: { email: string }) => {
      if (email === 'ali@example.test') return { ok: true, user: { id: 'U_ALI', real_name: 'Ali Example' } };
      throw Object.assign(new Error('An API error occurred: users_not_found'), { data: { error: 'users_not_found' } });
    }),
    list: answer(() => ({
      ok: true,
      members: [
        { id: 'U_ALI', name: 'ali', real_name: 'Ali Example', profile: { display_name: 'Ali' } },
        { id: 'U_ALI2', name: 'ali.k', real_name: 'Ali Khan', profile: {} },
        { id: 'U_GONE', name: 'gone', real_name: 'Gone Person', deleted: true },
      ],
    })),
  };

  auth = {
    test: answer(() => ({ ok: true, user_id: 'BCOMPANION', url: 'https://x.slack.com/' })),
  };

  reactions = {
    add: answer(() => ({ ok: true })),
    remove: answer(() => ({ ok: true })),
  };

  asClient(): WebClient {
    return this as unknown as WebClient;
  }
}

// The owner's user-token client: reads others' conversations.
export class FakeUserClient extends FakeSlack {
  rootUser = 'U_ALEX';
  rootText = 'please send the invoices';
  searches: string[] = []; // the queries search.messages was asked
  found: Json[] = []; // the matches it answers with

  search = {
    messages: answer((kw: Json) => {
      this.searches.push(str(kw['query']));
      return { ok: true, messages: { matches: this.found } };
    }),
  };

  override reset(): void {
    super.reset();
    this.searches = [];
    this.found = [];
    this.rootText = 'please send the invoices';
  }

  constructor() {
    super();
    this.conversations = {
      ...this.conversations,
      replies: answer((kw: Json) => ({
        ok: true,
        messages: [{ user: this.rootUser, ts: str(kw['ts'] ?? '1.0'), text: this.rootText }],
      })),
      history: answer(() => ({ ok: true, messages: [] })),
    };
  }
}

// What the Slack SDK throws for an API error.
export function slackError(error: string): Error {
  return Object.assign(new Error(`An API error occurred: ${error}`), {
    code: 'slack_webapi_platform_error',
    data: { ok: false, error },
  });
}

export function blocksOf(m: Json): Json[] {
  return Array.isArray(m['blocks']) ? (m['blocks'] as Json[]) : [];
}

// The contract suite's Slack: the Web API faked, Bolt's listeners driven directly, the owner's DM with the bot.
export const fakeChannel: MakeFakeChannel = async (ctx) => {
  const bot = new FakeSlack();
  const app = new App({
    authorize: () => Promise.resolve({ botToken: 'xoxb-test', botUserId: 'BCOMPANION' }),
    appToken: 'xapp-test',
    socketMode: true,
  });
  const transport = new SlackTransport(ctx, { client: bot.asClient(), user: null, app });
  await transport.connect();
  let n = 0;
  return {
    transport,
    ownerChat: 'D_OWNER',
    ownerWrites: async (text) => {
      n += 1;
      const event = {
        type: 'message',
        channel: 'D_OWNER',
        channel_type: 'im',
        user: OWNER,
        text,
        ts: `${1700000000 + n}.000100`,
      };
      await app.processEvent({
        body: {
          type: 'event_callback',
          team_id: 'T1',
          api_app_id: 'A1',
          event,
          event_id: `Ev${n}`,
          event_time: 1700000000 + n,
        },
        ack: async () => {},
      });
    },
    sent: () => bot.messages.map((c) => str(c['text'])),
  };
};
