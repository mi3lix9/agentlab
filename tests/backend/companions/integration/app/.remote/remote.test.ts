// Leafy on its channels service: each channel a RemoteTransport keyed so everything it stored keeps its key (its
// Slack and WhatsApp with bare ids keyed "slack" and "whatsapp", their bare ids routed to them)
// and a channel with qualified ids keys by its id. The links here are scripted; the service side of the
// same transport is tested end to end in tests/channels/channels/unit/remote.test.ts.
//   bun test --isolate ./tests/companion/app/integration/.remote
import './channels.ts';
import { config } from '#tests/backend/support/companion/env.ts';
import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { Message } from '@agentlab/platform/chat';
import type { ChannelLink, RemoteTransport } from '@agentlab/platform/chat/remote';
import * as requests from '#backend/src/features/cases/utils/requests.ts';
import { routing } from '#backend/src/features/companions/index.ts';
import { settled, tasking as tasks } from '#backend/src/features/tasks/index.ts';
import type { Directory, Inbound, Lookup, LookupCall, Policy, Query, Send, Sent } from '@agentlab/core/channels';
import { chat, remotes as channels, slackOrNull } from '#backend/src/features/channels/index.ts';
import { useHosts } from '#tests/backend/support/companion/wiring.ts';

const OWNER_SLACK = 'U_OWNER';
const OWNER_WA = '966500000000@s.whatsapp.net';

function directory(app: 'Slack' | 'WhatsApp', owner: string, more: Partial<Directory> = {}): Directory {
  return {
    flags: {
      APP: app,
      ACTS_AS_OWNER: app === 'Slack',
      HISTORY: app === 'Slack',
      KNOWS_DELETIONS: true,
      PUBLIC_BOT: false,
      TOPICS: false,
      GROUP_TOPICS: false,
      OWN_ACCOUNT: app === 'WhatsApp',
      REPLIES_ONLY: false,
      TRIGGER: app === 'WhatsApp',
      NATIVE: app === 'WhatsApp',
      SIGNS: app === 'WhatsApp',
      GROUP_DIRECT: app === 'WhatsApp',
      TEAM_GROUPS: false,
      GROUP_ACCESS: false,
      GUEST_FILES: false,
      AUTO_SETTLE: true,
      ROUTE_BY_NAME: app === 'WhatsApp',
      GONE: [],
    },
    workspace: app === 'Slack' ? 'https://team.slack.com' : '',
    botUser: app === 'Slack' ? 'B_LEAFY' : OWNER_WA,
    owner,
    dmOwner: app === 'Slack' ? 'D_OWNER' : OWNER_WA,
    connected: true,
    paired: true,
    pairingDetail: '',
    connectionError: '',
    colleagues: [],
    conversations: [],
    lookups: [],
    ...more,
  };
}

// What each scripted channel was asked, and what it answers.
class Scripted implements ChannelLink {
  readonly sends: Send[] = [];
  readonly policies: Policy[] = [];
  dir: Directory;
  slackReads: (q: Extract<Query, { op: 'slackApi' }>) => unknown = () => null; // Slack's answer to a raw read
  posted: (send: Send) => Sent | null = () => null; // a scripted answer to a send (else it is sent)

  constructor(dir: Directory) {
    this.dir = dir;
  }

  query(q: Query): Promise<{ result: unknown; lookups: Lookup[] }> {
    const result = q.op === 'directory' ? this.dir : q.op === 'slackApi' ? this.slackReads(q) : null;
    return Promise.resolve({ result, lookups: [] });
  }

  send(send: Send): Promise<Sent> {
    this.sends.push(send);
    return Promise.resolve(this.posted(send) ?? { ts: `${this.sends.length}.0`, thread: null, refused: null });
  }

  sendLater(send: Send): void {
    this.sends.push(send);
  }

  lookupNow(_calls: LookupCall[]): Lookup[] {
    return [];
  }

  policy(policy: Policy): Promise<void> {
    this.policies.push(policy);
    return Promise.resolve();
  }
}

const links = {
  'leafy-slack': new Scripted(directory('Slack', OWNER_SLACK)),
  'leafy-whatsapp': new Scripted(directory('WhatsApp', OWNER_WA)),
  'work-slack': new Scripted(directory('Slack', 'U_WORKOWNER', { workspace: 'https://work.slack.com' })),
} as const;

beforeAll(async () => {
  channels.plug((channel) => links[channel as keyof typeof links]);
  await chat.connect();
  await channels.connected();
});

describe('keys: what Leafy stored keeps its key', () => {
  test('its Slack and WhatsApp with bare ids keep the keys "slack" and "whatsapp"; a channel added since keys by its id', () => {
    expect(chat.KEYS).toEqual(['slack', 'whatsapp', 'work-slack']);
    expect(chat.MAIN_KEY).toBe('slack');
    expect(config.appOfKey('work-slack')).toBe('slack');
  });

  test('bare ids route to the channel of their app with bare ids; a qualified id to its own channel', () => {
    expect(chat.keyOf('C0123ABC')).toBe('slack');
    expect(chat.keyOf('D_OWNER')).toBe('slack');
    expect(chat.keyOf(OWNER_WA)).toBe('whatsapp');
    expect(chat.keyOf('work-slack/C0999')).toBe('work-slack');
    expect(chat.appOf('work-slack/C0999')).toBe('slack');
    expect(chat.keyOf(null)).toBe('slack'); // home
  });

  test("each channel's owner comes from the channel, under its key; no owner file is read", () => {
    expect(chat.owner('C0123ABC')).toBe(OWNER_SLACK);
    expect(chat.owner(OWNER_WA)).toBe(OWNER_WA);
    expect(chat.owner('work-slack/C0999')).toBe('work-slack/U_WORKOWNER');
    expect(config.isOwner('work-slack/U_WORKOWNER')).toBe(true);
    expect(config.owner()).toBe(OWNER_SLACK);
  });

  test("a feature is the owner's value on the channel's attachment, as the service tells it, else the default", async () => {
    const settings = (features: Record<string, unknown>): Parameters<typeof config.useSettings>[0] => [
      { channel: 'leafy-whatsapp', companion: 'leafy', app: 'whatsapp', home: true, paused: false, features },
      { channel: 'work-slack', companion: 'leafy', app: 'slack', home: false, paused: false, features: {} },
    ];
    config.useSettings(settings({ route_by_name: true }));
    try {
      expect(chat.featureOn(chat.keyOf(OWNER_WA), 'route_by_name')).toBe(true);
      expect(chat.featureOn(chat.keyOf('work-slack/C0999'), 'route_by_name')).toBe(false);
      expect(channels.policyFor('whatsapp', chat.transportOf('whatsapp') as RemoteTransport)).toEqual({
        access: expect.any(Array) as string[],
        dryRun: false,
      });
      // told while the companion runs, the new value applies at once
      await channels.heard({
        kind: 'setting',
        channel: 'leafy-whatsapp',
        home: true,
        paused: false,
        features: { route_by_name: false },
      });
      expect(chat.featureOn(chat.keyOf(OWNER_WA), 'route_by_name')).toBe(false);
    } finally {
      config.useSettings([]);
    }
  });

  test('a send goes to the channel the id is on, with the id as the app knows it', async () => {
    await chat.post('work-slack/C0999', null, 'at work');
    await chat.post('C0123ABC', null, 'at home');
    expect(links['work-slack'].sends.at(-1)).toMatchObject({ op: 'post', conversation: 'C0999', text: 'at work' });
    expect(links['leafy-slack'].sends.at(-1)).toMatchObject({ op: 'post', conversation: 'C0123ABC', text: 'at home' });
  });

  test('the Slack-only features run on its own Slack, through the channel', () => {
    expect(slackOrNull()).not.toBeNull();
  });
});

describe("the owner's tag in a DM it is not in", () => {
  const SLACK_LINK = links['leafy-slack'];
  const ASK = '<@B_LEAFY> take this over. Add the export button and open a PR';
  const asked: Message = {
    channel: 'D_COLLEAGUE',
    ts: '200.2',
    thread: '200.1',
    user: OWNER_SLACK,
    text: 'take this over. Add the export button and open a PR',
    raw_text: ASK,
    files: [],
    mentioned: true,
    dm: true,
    bot: false,
    native: {
      channel: 'D_COLLEAGUE',
      channel_type: 'im',
      ts: '200.2',
      thread_ts: '200.1',
      user: OWNER_SLACK,
      text: ASK,
    },
  };
  let started: Parameters<typeof tasks.start>[] = [];

  beforeEach(() => {
    useHosts();
    requests.known.clear();
    started = [];
    SLACK_LINK.sends.length = 0;
    SLACK_LINK.slackReads = (q) => {
      if (q.method === 'conversations.history' && !q.owner) return { ok: false, error: 'channel_not_found' };
      if (q.method === 'conversations.replies')
        return { ok: true, messages: [{ user: 'U_COLLEAGUE', ts: '200.1', text: 'a bug' }] };
      if (q.method === 'users.info') return { ok: true, user: { id: 'U_COLLEAGUE', real_name: 'Colin' } };
      if (q.method === 'conversations.info') return { ok: true, channel: { is_im: true, user: 'U_COLLEAGUE' } };
      return null;
    };
    spyOn(tasks, 'start').mockImplementation((...args) => {
      started.push(args);
      return Promise.resolve();
    });
    spyOn(Bun, 'sleep').mockResolvedValue(undefined);
  });

  afterEach(() => {
    SLACK_LINK.slackReads = () => null;
    SLACK_LINK.posted = () => null;
  });

  test("the Slack-only features know the bot and the owner's DM with it from the channel", () => {
    expect(slackOrNull()?.botUser()).toBe('B_LEAFY');
    expect(slackOrNull()?.dmOwner()).toBe('D_OWNER');
  });

  test("it takes the task and says in the owner's DM with it where it was called", async () => {
    await routing.route(asked);
    await settled();
    const post = SLACK_LINK.sends.find((s) => s.op === 'post');
    expect(post).toMatchObject({ conversation: 'D_OWNER' });
    expect(JSON.stringify(post)).toContain('From your DM with');
    expect(started).toHaveLength(1);
    expect(started[0]?.[0]).toBe('D_OWNER');
    expect(started[0]?.[4]?.[0]).toMatchObject({ kind: 'dm' });
    expect(started[0]?.[4]?.[1]).toHaveLength(1); // the thread it was asked in, read with the owner's token
  });

  test('a refused first line is tried again and the task still starts', async () => {
    let tries = 0;
    SLACK_LINK.posted = () => (++tries < 3 ? { ts: null, thread: null, refused: 'ratelimited' } : null);
    await routing.route(asked);
    await settled();
    expect(tries).toBe(3);
    expect(started).toHaveLength(1);
  });

  test("a first line Slack keeps refusing is recorded as failed with Slack's reason, never dropped silently", async () => {
    SLACK_LINK.posted = () => ({
      ts: null,
      thread: null,
      refused: 'channel_not_found',
    });
    const event = spyOn(config.COMP, 'event');
    await routing.route(asked);
    await settled();
    expect(started).toEqual([]);
    expect(event).toHaveBeenCalledWith(
      'failed',
      expect.stringContaining('was not taken up'),
      expect.objectContaining({ detail: 'channel_not_found', ok: false }),
    );
  });
});

describe('policy: each channel is told who may give work there', () => {
  test("its access list, cut to each channel's own people, as the app knows them", async () => {
    config.setSettings({ access: ['U_ANA', 'work-slack/U_BEN', '966511111111@s.whatsapp.net'] });
    await channels.tellPolicies();
    expect(links['leafy-slack'].policies.at(-1)?.access).toEqual(['U_ANA']);
    expect(links['work-slack'].policies.at(-1)?.access).toEqual(['U_BEN']);
    expect(links['leafy-whatsapp'].policies.at(-1)?.access).toEqual(['966511111111@s.whatsapp.net']);
    const told = links['leafy-slack'].policies.length;
    await channels.tellPolicies(); // unchanged: not told again
    expect(links['leafy-slack'].policies.length).toBe(told);
  });

  test("a grant the owner gives in a chat goes into Leafy's settings, qualified as Leafy keeps ids", async () => {
    const grant: Inbound = { kind: 'grant', channel: 'work-slack', user: 'U_CARA', on: true };
    await channels.heard(grant);
    expect(config.accessList()).toContain('work-slack/U_CARA');
    await channels.tellPolicies();
    expect(links['work-slack'].policies.at(-1)?.access).toEqual(['U_BEN', 'U_CARA']);
  });
});

describe('settings: what the owner set on each attachment, as the service keeps it', () => {
  const list = (home: string, paused: string[] = []): Parameters<typeof config.useSettings>[0] =>
    ['leafy-slack', 'leafy-whatsapp', 'work-slack'].map((channel) => ({
      channel,
      companion: 'leafy',
      app: channel.endsWith('whatsapp') ? 'whatsapp' : 'slack',
      home: channel === home,
      paused: paused.includes(channel),
      features: {},
    }));
  afterEach(() => {
    config.useSettings([]);
    chat.setPaused([]);
  });

  test('the home channel is the one flagged, by its key; none flagged leaves the first channel', () => {
    expect(config.home()).toBe('');
    config.useSettings(list('leafy-whatsapp', ['work-slack']));
    expect([config.home(), config.paused()]).toEqual(['whatsapp', ['work-slack']]);
  });

  test('a setting the service tells while the companion runs changes home and pauses at once', async () => {
    config.useSettings(list('leafy-slack'));
    await channels.heard({ kind: 'setting', channel: 'leafy-whatsapp', home: true, paused: false, features: {} });
    await channels.heard({ kind: 'setting', channel: 'leafy-slack', home: false, paused: true, features: {} });
    expect([config.home(), config.paused()]).toEqual(['whatsapp', ['slack']]);
    expect(chat.home()).toBe('whatsapp');
    expect(await chat.post('C0123ABC', null, 'hi')).toBeNull(); // Slack is turned off now
  });
});
