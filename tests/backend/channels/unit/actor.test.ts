// A channel run end to end: the lifecycle driven by what its transport says (a scripted transport), and the real
// adapters through their fakes: Telegram heard and answered, a shared WhatsApp channel with two companions on their own
// triggers, each answer signed with its companion's name, the floor and hooks applied to sends, and live attach and
// detach through the service and its HTTP API.
import { afterEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { readApproval, signApproval } from '@agentlab/platform/auth/approval';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { ChannelContext, Message, Transport } from '@agentlab/platform/chat';
import { settled } from '@agentlab/platform/chat/later';
import type { WhatsappTransport } from '@agentlab/platform/chat/whatsapp/transport';
import { OWNER, SECRET, event, payload, fakeChannel as whatsappFake } from '@agentlab/platform/chat/whatsapp/fake';
import { fakeChannel as telegramFake } from '@agentlab/platform/chat/telegram/fake';
import type { FakeChannel, MakeFakeChannel } from '@agentlab/platform/chat/testing';
import {
  DOWN_AFTER_MS,
  lookupKey,
  type Attachment,
  type Channel,
  type HookAsk,
  type LookupCall,
  type Inbound,
  type Send,
} from '@agentlab/core/channels';
import type { Worker } from 'bullmq';
import { logger } from '@agentlab/platform/log';
import {
  ChannelActor,
  Held,
  keyApprover,
  NO_APPROVAL_KEY,
  NotLive,
  RETRY_CAP,
  type Opener,
  type Sink,
} from '#backend/src/features/channels/index.ts';
import { HOLD_TRIES, PER_MINUTE } from '#backend/src/features/channels/utils/floor.ts';
import { NO_HOOKS, type Hooks } from '#backend/src/features/channels/utils/hooks.ts';
import { depsOf, featuresOf, openMemory, seedChannel, type Memory } from '#tests/backend/support/channels/db.ts';
import Fastify, { type FastifyInstance } from 'fastify';
import { Effect } from 'effect';

const log = logger('channels-test', () => {});

class MemorySink implements Sink {
  readonly jobs = new Map<string, [string, Inbound]>(); // job id -> companion, event: a job id queues once
  deliver(companion: string, inbound: Inbound, jobId: string): Promise<void> {
    if (!this.jobs.has(`${companion}/${jobId}`)) this.jobs.set(`${companion}/${jobId}`, [companion, inbound]);
    return Promise.resolve();
  }
  messages(companion?: string): { companion: string; text: string }[] {
    return [...this.jobs.values()].flatMap(([c, i]) =>
      i.kind === 'message' && (!companion || c === companion) ? [{ companion: c, text: i.message.text }] : [],
    );
  }
  states(companion: string): string[] {
    return [...this.jobs.values()].flatMap(([c, i]) =>
      i.kind === 'status' && c === companion ? [i.status.state] : [],
    );
  }
}

function attach(companion: string, more: Partial<Attachment> = {}): Attachment {
  const name = companion[0]?.toUpperCase() + companion.slice(1);
  return { companion, name, default: false, triggers: [], access: [], hooks: null, ...more };
}

interface World {
  memory: Memory;
  sink: MemorySink;
  dir: string;
  deps: ConstructorParameters<typeof ChannelActor>[1];
}

const worlds: World[] = [];

function world(open: Opener, hooks: Hooks = NO_HOOKS): World {
  const dir = mkdtempSync(join(tmpdir(), 'channels-'));
  const memory = openMemory();
  const sink = new MemorySink();
  const paths = { secrets: join(dir, 'secrets'), spool: join(dir, 'spool') };
  const w = { memory, sink, dir, deps: depsOf(memory.db, { log, sink, hooks, open, paths, watchMs: 60_000 }) };
  worlds.push(w);
  return w;
}

function secrets(w: World, channel: string, files: Record<string, string>): void {
  const dir = join(w.dir, 'secrets', channel);
  mkdirSync(dir, { recursive: true });
  for (const [f, v] of Object.entries(files)) writeFileSync(join(dir, f), v);
}

const running: ChannelActor[] = [];
afterEach(async () => {
  setSystemTime();
  await settled();
  for (const a of running.splice(0)) await a.stop();
  for (const app of apps.splice(0)) await app.close();
  for (const w of worlds.splice(0)) {
    w.memory.close();
    rmSync(w.dir, { recursive: true, force: true });
  }
});

const apps: FastifyInstance[] = [];

function run(c: Channel, w: World): ChannelActor {
  seedChannel(w.deps, c);
  const actor = new ChannelActor(c, w.deps);
  running.push(actor);
  return actor;
}

// --- the lifecycle, from what a scripted transport says -----------------------------------------------------------

interface Script {
  up: boolean;
  paired: boolean;
  connectFails: string;
  endServe: (error?: Error) => void;
  heard: (m: Message) => Promise<void>;
  posts: string[];
  uploads: string[];
  access: string[]; // whom the app itself admits (accessIn)
}

function scripted(): [Opener, Script] {
  const s: Script = {
    up: true,
    paired: true,
    connectFails: '',
    endServe: () => undefined,
    heard: () => Promise.resolve(),
    posts: [],
    uploads: [],
    access: [],
  };
  const open: Opener = (ctx: ChannelContext) =>
    Promise.resolve({
      connect: () => (s.connectFails ? Promise.reject(new Error(s.connectFails)) : Promise.resolve('')),
      serve: () =>
        new Promise<void>((done, reject) => {
          s.endServe = (error) => {
            if (error) reject(error);
            else done();
          };
        }),
      close: () => Promise.resolve(),
      connected: () => s.up,
      paired: () => s.paired,
      pairingDetail: () => (s.paired ? '' : 'not linked'),
      connectionError: () => (s.up ? '' : 'reconnecting'),
      workspace: () => '',
      onMessage: (fn: (m: Message) => Promise<void>) => {
        s.heard = fn;
      },
      onAction: () => undefined,
      onChange: () => undefined,
      watchLines: () => undefined,
      SIGNS: false,
      accessIn: (_c: string, user: string) => s.access.includes(user),
      dmOwner: () => 'D_OWNER',
      lastError: () => '',
      post: (_c: string, _t: string | null, text: string) => {
        s.posts.push(text);
        return Promise.resolve(`${s.posts.length}.0`);
      },
      upload: (_c: string, _t: string | null, paths: string[]) => {
        s.uploads.push(...paths.map((p) => `${basename(p)}: ${readFileSync(p, 'utf8')}`)); // what it sends, read now
        return Promise.resolve('9.0');
      },
      ctx,
    } as unknown as Transport);
  return [open, s];
}

const SLACK: Channel = {
  id: 'home-slack',
  app: 'slack',
  owner: 'sam',
  label: 'Home',
  attach: [attach('leafy', { default: true })],
};
const SLACK_SECRETS = { 'owner.txt': 'U_OWNER', 'bot-token.txt': 'xoxb-1', 'app-token.txt': 'xapp-1' };

describe('the lifecycle', () => {
  test('without its secrets it stays unconfigured; with them it connects and goes live, and each attached companion is told', async () => {
    const [open] = scripted();
    const w = world(open);
    const actor = run(SLACK, w);
    await actor.start();
    expect(actor.status().state).toBe('unconfigured');
    secrets(w, 'home-slack', SLACK_SECRETS);
    await actor.start();
    expect(actor.status().state).toBe('live');
    await settled();
    expect(w.sink.states('leafy')).toEqual(['connecting', 'live']);
  });

  test('a link that needs the person waits in pairing, then goes live once paired', async () => {
    const [open, s] = scripted();
    s.paired = false;
    const w = world(open);
    secrets(w, 'home-slack', SLACK_SECRETS);
    const actor = run(SLACK, w);
    await actor.start();
    expect(actor.status().state).toBe('pairing');
    s.paired = true;
    actor.look();
    expect(actor.status().state).toBe('live');
  });

  test('a dropped connection goes offline; a revoked token fails with its reason and is not retried', async () => {
    const [open, s] = scripted();
    const w = world(open);
    secrets(w, 'home-slack', SLACK_SECRETS);
    const actor = run(SLACK, w);
    await actor.start();
    s.up = false;
    actor.look();
    expect(actor.status().state).toBe('offline');
    await actor.stop();
    s.connectFails = 'An API error occurred: invalid_auth';
    const again = run(SLACK, w); // from the persisted snapshot
    expect(again.status().state).toBe('offline');
    again.life.send({ type: 'RETRY' });
    await again.control('RESTART');
    expect(again.status()).toMatchObject({ state: 'failed', reason: 'token_revoked' });
  });

  test('a channel that was up is down at once; one that never connected, or a started service, shows connecting for a minute first', async () => {
    const [open, s] = scripted();
    const w = world(open);
    secrets(w, 'home-slack', SLACK_SECRETS);
    const actor = run(SLACK, w);
    await actor.start();
    s.up = false;
    actor.look();
    expect(actor.status()).toMatchObject({ state: 'offline', graceUntilMs: 0 }); // it was live
    await actor.stop();
    const restarted = run(SLACK, w); // a started service has not shown it down yet
    const { sinceMs, graceUntilMs } = restarted.status();
    expect(graceUntilMs).toBe(sinceMs + DOWN_AFTER_MS);
    const [openFails, f] = scripted();
    f.connectFails = 'network unreachable';
    const fw = world(openFails);
    secrets(fw, 'home-slack', SLACK_SECRETS);
    const never = run(SLACK, fw);
    await never.start();
    expect(never.status().state).toBe('offline'); // it never connected
    expect(never.status().graceUntilMs).toBe(never.status().sinceMs + DOWN_AFTER_MS);
  });

  test("a transport whose serve() returns once it is started (Slack's, WhatsApp's) stays live", async () => {
    const [open, s] = scripted();
    s.up = false; // Slack is up only once app.start() resolved
    const w = world(open);
    secrets(w, 'home-slack', SLACK_SECRETS);
    const actor = run(SLACK, w);
    await actor.start();
    expect(actor.status().state).toBe('connecting');
    s.up = true;
    s.endServe();
    await Bun.sleep(0);
    expect(actor.status().state).toBe('live');
    actor.look();
    expect(actor.status()).toMatchObject({ state: 'live', retries: 0 });
  });

  test('a transport not up by the connect deadline has dropped, and is retried', async () => {
    const [open, s] = scripted();
    s.up = false;
    const w = world(open);
    w.deps.connectMs = 0;
    secrets(w, 'home-slack', SLACK_SECRETS);
    const actor = run(SLACK, w);
    await actor.start();
    await Bun.sleep(1);
    actor.look();
    expect(actor.status().state).toBe('offline');
  });

  test('a transport that stops serving goes offline, and retries until the cap gives up', async () => {
    const [open, s] = scripted();
    const w = world(open);
    secrets(w, 'home-slack', SLACK_SECRETS);
    const actor = run(SLACK, w);
    await actor.start();
    s.endServe(new Error('socket closed'));
    await Bun.sleep(0);
    expect(actor.status().state).toBe('offline');
    for (let n = 0; n < RETRY_CAP; n++) {
      actor.life.send({ type: 'RETRY' });
      actor.life.send({ type: 'DROPPED' });
    }
    actor.life.send({ type: 'GIVE_UP' });
    expect(actor.status()).toMatchObject({ state: 'failed', reason: 'retries_exhausted', retries: RETRY_CAP });
  });

  test('a service start connects an offline channel at once with its retries reset; a failed one waits for Restart', async () => {
    const [open, s] = scripted();
    const w = world(open);
    secrets(w, 'home-slack', SLACK_SECRETS);
    const actor = run(SLACK, w);
    await actor.start();
    s.endServe(new Error('socket closed'));
    await Bun.sleep(0);
    for (let n = 0; n < RETRY_CAP - 1; n++) {
      actor.life.send({ type: 'RETRY' });
      actor.life.send({ type: 'DROPPED' });
    }
    expect(actor.status()).toMatchObject({ state: 'offline', retries: RETRY_CAP - 1 });
    await actor.stop();
    const restarted = run(SLACK, w); // the service started again, from the persisted snapshot
    await restarted.start();
    expect(restarted.status()).toMatchObject({ state: 'live', retries: 0 });
    restarted.life.send({ type: 'FATAL', reason: 'token_revoked' });
    await restarted.stop();
    const failed = run(SLACK, w);
    await failed.start();
    expect(failed.status()).toMatchObject({ state: 'failed', reason: 'token_revoked' });
    await failed.control('RESTART');
    expect(failed.status()).toMatchObject({ state: 'live', retries: 0 });
  });

  test("a person's Restart of an offline channel connects it now, its retries reset", async () => {
    const [open, s] = scripted();
    const w = world(open);
    secrets(w, 'home-slack', SLACK_SECRETS);
    const actor = run(SLACK, w);
    await actor.start();
    s.endServe(new Error('socket closed'));
    await Bun.sleep(0);
    actor.life.send({ type: 'RETRY' });
    actor.life.send({ type: 'DROPPED' });
    expect(actor.status()).toMatchObject({ state: 'offline', retries: 1 });
    await actor.control('RESTART');
    expect(actor.status()).toMatchObject({ state: 'live', retries: 0 });
  });

  test('paused: nothing heard is routed, every send is refused; resumed, it connects again', async () => {
    const [open, s] = scripted();
    const w = world(open);
    secrets(w, 'home-slack', SLACK_SECRETS);
    const actor = run(SLACK, w);
    await actor.start();
    await actor.control('PAUSE');
    expect(await actor.heard(slackMessage('hello', { dm: true }))).toBeNull();
    const sent = await actor.send('leafy', { op: 'post', conversation: 'D_OWNER', thread: null, text: 'hi' });
    expect(sent.refused).toContain('paused');
    expect(s.posts).toEqual([]);
    expect((await actor.control('RESUME')).state).toBe('live');
  });

  test('a send while it is connecting waits (its job is tried again), never dropped', async () => {
    const [open, s] = scripted();
    s.up = false;
    const w = world(open);
    secrets(w, 'home-slack', SLACK_SECRETS);
    const actor = run(SLACK, w);
    await actor.start();
    expect(actor.status().state).toBe('connecting');
    expect(actor.send('leafy', { op: 'post', conversation: 'D_OWNER', thread: null, text: 'hi' })).rejects.toThrow(
      NotLive,
    );
  });
});

test('a companion writing into a person’s chat makes them someone who matters', async () => {
  const [open] = scripted();
  const w = world(open);
  secrets(w, 'home-slack', SLACK_SECRETS);
  const actor = run(SLACK, w);
  await actor.start();
  w.deps.people.sync('home-slack', [
    { id: 'U_RAMI', name: 'Rami Haddad', phone: '', email: '', handle: 'rami', aliases: [] },
    { id: 'U_LENA', name: 'Lena Park', phone: '', email: '', handle: 'lena', aliases: [] },
  ]);
  expect(w.deps.people.page().people).toEqual([]);
  await actor.send('leafy', { op: 'post', conversation: 'U_RAMI', thread: null, text: 'hi' });
  expect(w.deps.people.page().people.map((p) => p.name)).toEqual(['Rami Haddad']);
  expect(w.deps.people.page().people[0]?.apps[0]?.lastMs).toBeGreaterThan(0);
});

test("on a shared channel whose transport doesn't sign, each send is signed once with its companion; a sole one not", async () => {
  const [open, s] = scripted(); // a transport that doesn't sign (SIGNS false)
  const w = world(open);
  const self: Channel = { ...SLACK, id: 'home-self', app: 'whatsapp' };
  secrets(w, 'home-self', { 'whatsapp-gowa.env': 'APP_BASIC_AUTH=channels:x\n' });
  const actor = run(self, w);
  await actor.start();
  const post = (text: string) => ({ op: 'post' as const, conversation: 'D_OWNER', thread: null, text });
  await actor.send('leafy', post('alone'));
  actor.channel = { ...self, attach: [...self.attach, attach('sage', { triggers: ['/sage'] })] };
  seedChannel(w.deps, actor.channel); // what applying the new attachments writes
  await actor.send('sage', post('shared'));
  await actor.send('leafy', post('shared too'));
  expect(s.posts).toEqual(['alone', 'Sage: shared', 'Leafy: shared too']);
});

test("an upload sends only the companion's own spool files: a link it made to the service's files is refused", async () => {
  const [open, s] = scripted();
  const w = world(open);
  secrets(w, 'home-slack', SLACK_SECRETS);
  const actor = run(SLACK, w);
  await actor.start();
  const spool = join(w.dir, 'spool', 'leafy');
  mkdirSync(join(spool, 'notes'), { recursive: true });
  writeFileSync(join(spool, 'notes', 'report.txt'), 'hi');
  symlinkSync(join(w.dir, 'secrets', 'home-slack', 'bot-token.txt'), join(spool, 'token.txt'));
  symlinkSync(join(w.dir, 'secrets'), join(spool, 'keys'));
  symlinkSync(join(spool, 'notes'), join(spool, 'also'));
  const upload = (file: string) => ({
    op: 'upload' as const,
    conversation: 'D_OWNER',
    thread: null,
    files: [file],
    comment: null,
  });
  for (const file of ['token.txt', 'keys/home-slack/bot-token.txt', '../../secrets/home-slack/bot-token.txt']) {
    expect((await actor.send('leafy', upload(file))).refused).toContain('outside its spool folder');
  }
  expect((await actor.send('leafy', upload('notes/report.txt'))).refused).toBeNull();
  expect((await actor.send('leafy', upload('also/report.txt'))).refused).toBeNull(); // a link inside it is its own
  expect(s.uploads).toEqual(['report.txt: hi', 'report.txt: hi']);
  expect(readdirSync(join(w.dir, 'spool', '.staging'))).toEqual([]); // its copies are gone once sent
  rmSync(w.dir, { recursive: true, force: true });
});

test('an upload into a thread is sent though Slack names no message for it', async () => {
  const [scriptedOpen, s] = scripted();
  const w = world(async (ctx) => {
    const t = await scriptedOpen(ctx);
    // Slack's files.uploadV2 into a thread answers with no message ts
    return {
      ...t,
      upload: async (...args: Parameters<Transport['upload']>) => {
        await t.upload(...args);
        return null;
      },
    };
  });
  secrets(w, 'home-slack', SLACK_SECRETS);
  const actor = run(SLACK, w);
  await actor.start();
  const spool = join(w.dir, 'spool', 'leafy');
  mkdirSync(spool, { recursive: true });
  writeFileSync(join(spool, 'shot.png'), 'png');
  const sent = await actor.send('leafy', {
    op: 'upload',
    conversation: 'D_OWNER',
    thread: '1.0',
    files: ['shot.png'],
    comment: 'the draft',
  });
  expect(sent.refused).toBeNull();
  expect(sent.ts).toBeNull();
  expect(s.uploads).toEqual(['shot.png: png']);
  rmSync(w.dir, { recursive: true, force: true });
});

test('a raw Slack call Slack refuses answers with Slack\'s own reason, not "not sent"', async () => {
  const [scriptedOpen] = scripted();
  const refusal = { ok: false, error: 'channel_not_found' };
  const w = world(async (ctx) => ({ ...(await scriptedOpen(ctx)), api: () => Promise.resolve(refusal) }));
  secrets(w, 'home-slack', SLACK_SECRETS);
  const actor = run(SLACK, w);
  await actor.start();
  const sent = await actor.send('leafy', {
    op: 'slackApi',
    conversation: 'D_COLLEAGUE',
    method: 'chat.postMessage',
    args: { text: 'hi' },
  });
  expect(sent).toMatchObject({ ts: null, refused: null, answer: refusal });
  rmSync(w.dir, { recursive: true, force: true });
});

test("an upload's file swapped for a link while the transport sends it still sends what was checked", async () => {
  const [scriptedOpen, s] = scripted();
  const w = world(async (ctx) => {
    const t = await scriptedOpen(ctx);
    return {
      ...t,
      upload: async (c: string, th: string | null, paths: string[]) => {
        swap(); // the companion's move, between the service's check and the app reading the file
        return t.upload(c, th, paths, null, false);
      },
    };
  });
  secrets(w, 'home-slack', SLACK_SECRETS);
  const spool = join(w.dir, 'spool', 'leafy');
  mkdirSync(spool, { recursive: true });
  writeFileSync(join(spool, 'report.txt'), 'hi');
  const swap = (): void => {
    rmSync(join(spool, 'report.txt'));
    symlinkSync(join(w.dir, 'secrets', 'home-slack', 'bot-token.txt'), join(spool, 'report.txt'));
  };
  const actor = run(SLACK, w);
  await actor.start();
  const sent = await actor.send('leafy', {
    op: 'upload',
    conversation: 'D_OWNER',
    thread: null,
    files: ['report.txt'],
    comment: null,
  });
  expect(sent.refused).toBeNull();
  expect(s.uploads).toEqual(['report.txt: hi']); // never the bot token the link now points at
  rmSync(w.dir, { recursive: true, force: true });
});

test("a file a read saves never lands outside the companion's folder, whatever it swaps in meanwhile", async () => {
  const [scriptedOpen] = scripted();
  let swap = (): void => undefined;
  const w = world(async (ctx) => ({
    ...(await scriptedOpen(ctx)),
    fetchFile: async (_f: unknown, folder: string): Promise<[string, string]> => {
      swap(); // the companion's move, after the service looked at the folder
      const path = join(ctx.files, folder, 'from-chat.txt');
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, 'from the chat');
      return Promise.resolve([path, '']);
    },
  }));
  secrets(w, 'home-slack', SLACK_SECRETS);
  const spool = join(w.dir, 'spool', 'leafy');
  mkdirSync(join(spool, 'in'), { recursive: true });
  const actor = run(SLACK, w);
  await actor.start();
  const fetch = { op: 'fetch' as const, file: { id: 'F1' }, folder: 'in' };
  expect((await actor.query('leafy', fetch)).result).toEqual(['in/from-chat.txt', '']);
  expect(readFileSync(join(spool, 'in', 'from-chat.txt'), 'utf8')).toBe('from the chat');
  swap = () => {
    rmSync(join(spool, 'in'), { recursive: true });
    symlinkSync(join(w.dir, 'secrets', 'home-slack'), join(spool, 'in'));
  };
  expect(await actor.query('leafy', fetch).then(() => '', String)).toContain('its own spool folder');
  expect(readdirSync(join(w.dir, 'secrets', 'home-slack')).sort()).toEqual(Object.keys(SLACK_SECRETS).sort());
  rmSync(w.dir, { recursive: true, force: true });
});

function slackMessage(text: string, more: Partial<Message> = {}): Message {
  return {
    channel: 'D_OWNER',
    ts: '100.1',
    thread: null,
    user: 'U_OWNER',
    text,
    raw_text: text,
    files: [],
    mentioned: false,
    dm: false,
    bot: false,
    native: null,
    ...more,
  };
}

// --- through the real adapters' fakes -----------------------------------------------------------------------------

// Opens the app's real transport through its contract fake, connected and serving as far as the fake goes.
function fakeOpener(make: MakeFakeChannel, fakes: FakeChannel[]): Opener {
  return async (ctx) => {
    const fake = await make(ctx);
    fakes.push(fake);
    const t = fake.transport;
    return Object.assign(t, {
      connect: () => Promise.resolve(''),
      serve: () => new Promise<void>(() => undefined),
      connected: () => true,
      paired: () => true,
    });
  };
}

// A bot channel hands its one companion everything and leaves who may give work to it: the companion asks the
// service (accessIn), so the access list the person gave its attachment must be in that answer, or it is never used.
describe("a channel's access list reaches the companion that decides", () => {
  const FRIEND = 'U_FRIEND';
  const BOT: Channel = { ...SLACK, attach: [attach('leafy', { default: true, access: [FRIEND] })] };
  const accessFor = (w: World, ts: string, user: string): unknown => {
    const job = [...w.sink.jobs.values()].find(([, i]) => i.kind === 'message' && i.message.ts === ts);
    if (job?.[1].kind !== 'message') throw new Error(`no message ${ts}`);
    return new Map(job[1].lookups).get(lookupKey(['accessIn', 'C_TEAM', user]));
  };

  test('a message from someone on it says they have access; from anyone else, not', async () => {
    const [open] = scripted();
    const w = world(open);
    secrets(w, 'home-slack', SLACK_SECRETS);
    const actor = run(BOT, w);
    await actor.start();
    const heard = (user: string, ts: string) =>
      actor.heard(slackMessage('hi', { channel: 'C_TEAM', user, ts, mentioned: true }));
    expect(await heard(FRIEND, '1.1')).toBe('leafy');
    expect(await heard('U_STRANGER', '1.2')).toBe('leafy');
    expect(accessFor(w, '1.1', FRIEND)).toBe(true);
    expect(accessFor(w, '1.2', 'U_STRANGER')).toBe(false);
  });

  test("the app's own yes still counts, and an ask now has the same answers", async () => {
    const [open, s] = scripted();
    s.access = ['U_GROUP_ADMIN'];
    const w = world(open);
    secrets(w, 'home-slack', SLACK_SECRETS);
    const actor = run(BOT, w);
    await actor.start();
    const calls = ['U_GROUP_ADMIN', FRIEND, 'U_STRANGER'].map((u): LookupCall => ['accessIn', 'C_TEAM', u]);
    const answers = new Map((await actor.query('leafy', { op: 'lookup', calls })).lookups);
    expect(calls.map((c) => answers.get(lookupKey(c)))).toEqual([true, true, false]);
  });

  test("a person's message sent through an app reaches the companion, a bot's does not", async () => {
    const [open] = scripted();
    const w = world(open);
    secrets(w, 'home-slack', SLACK_SECRETS);
    const actor = run(BOT, w);
    await actor.start();
    const viaApp = { bot_id: 'B_APP', app_id: 'A_APP', bot_profile: { name: 'Some Assistant' } };
    const said = (ts: string, bot: boolean) =>
      actor.heard(slackMessage('hi', { channel: 'C_TEAM', user: FRIEND, ts, mentioned: true, bot, native: viaApp }));
    expect(await said('2.1', false)).toBe('leafy');
    expect(await said('2.2', true)).toBeNull();
    expect(w.sink.messages('leafy').map((m) => m.text)).toEqual(['hi']);
  });

  test("one companion's list never admits anyone to another", async () => {
    const [open] = scripted();
    const w = world(open);
    secrets(w, 'home-slack', SLACK_SECRETS);
    const two: Channel = {
      ...SLACK,
      attach: [attach('leafy', { default: true }), attach('sage', { access: [FRIEND] })],
    };
    const actor = run(two, w);
    await actor.start();
    const ask = async (companion: string) =>
      new Map((await actor.query(companion, { op: 'lookup', calls: [['accessIn', 'C_TEAM', FRIEND]] })).lookups).get(
        lookupKey(['accessIn', 'C_TEAM', FRIEND]),
      );
    expect(await ask('sage')).toBe(true);
    expect(await ask('leafy')).toBe(false);
  });
});

describe('Telegram, through its fake', () => {
  const TG: Channel = {
    id: 'home-telegram',
    app: 'telegram',
    owner: 'sam',
    label: 'Home',
    attach: [attach('leafy', { default: true })],
  };

  test("the owner's DM reaches the default companion once (a re-delivery is the same job), and its answer goes back", async () => {
    const fakes: FakeChannel[] = [];
    const w = world(fakeOpener(telegramFake, fakes));
    secrets(w, 'home-telegram', { 'telegram-owner.txt': '1001', 'telegram-bot-token.txt': '123:TEST' });
    const actor = run(TG, w);
    await actor.start();
    expect(actor.status().state).toBe('live');
    const fake = fakes[0] as FakeChannel;
    await fake.ownerWrites('what is on today');
    await settled();
    expect(w.sink.messages()).toEqual([{ companion: 'leafy', text: 'what is on today' }]);
    const job = [...w.sink.jobs.values()].find(([, i]) => i.kind === 'message');
    if (job?.[1].kind !== 'message') throw new Error('no message job');
    await actor.heard({ ...job[1].message, native: null }); // the same update again
    expect(w.sink.messages()).toHaveLength(1);
    const sent = await actor.send('leafy', {
      op: 'post',
      conversation: fake.ownerChat,
      thread: null,
      text: 'Three meetings.',
    });
    expect(sent.refused).toBeNull();
    expect(sent.ts).not.toBeNull();
    expect(fake.sent().some((s) => s.includes('Three meetings.'))).toBe(true);
  });

  test("the owner's press of a watch button the service posted is signed; anyone else's, another button, or a button it never posted, not", async () => {
    const keys = generateKeyPairSync('ed25519');
    const pem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const pub = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const fakes: FakeChannel[] = [];
    const w = world(fakeOpener(telegramFake, fakes));
    secrets(w, 'home-telegram', { 'telegram-owner.txt': '1001', 'telegram-bot-token.txt': '123:TEST' });
    w.deps.approve = (button) => ({ approval: signApproval(pem, 'chat', button) });
    const actor = run(TG, w);
    await actor.start();
    const chat = (fakes[0] as FakeChannel).ownerChat;
    const MERGE = 'w1|h1|c1';
    const look = { buttons: [['watch_merge', 'Merge', MERGE, 'primary'] as [string, string, string, 'primary']] };
    const card = await actor.send('leafy', { op: 'post', conversation: chat, thread: null, text: 'Merge it?', look });
    // a message of the companion's own with no buttons the service rendered (as a raw API call would post one)
    const plain = await actor.send('leafy', { op: 'post', conversation: chat, thread: null, text: 'Allow it?' });
    const press = (user: string, action: string, value: string, ts = card.ts ?? '') =>
      actor.pressed({ action, value, user, channel: chat, ts, thread: null });
    await press('1001', 'watch_merge', MERGE);
    await press('2002', 'watch_merge', MERGE); // someone else in the chat
    await press('1001', 'help_more', MERGE);
    await press('1001', 'watch_merge', 'w1|h1|c0'); // a value it never posted
    await press('1001', 'watch_confirm', 'w1||s1', plain.ts ?? ''); // on a message it posted no watch button on
    const actions = [...w.sink.jobs.values()].flatMap(([, i]) => (i.kind === 'action' ? [i.action] : []));
    expect(actions.map((a) => [a.user, a.action, Boolean(a.approval)])).toEqual([
      ['1001', 'watch_merge', true],
      ['2002', 'watch_merge', false],
      ['1001', 'help_more', false],
      ['1001', 'watch_merge', false],
      ['1001', 'watch_confirm', false],
    ]);
    const approved = readApproval(actions[0]?.approval ?? '', () => pub);
    expect([approved?.by, approved?.action, approved?.value]).toEqual(['chat', 'watch_merge', MERGE]);
  });

  test('with no approval key the press says so and the log too, instead of going on unsigned', () => {
    const lines: string[] = [];
    const caught = { ...log, error: (...a: unknown[]) => lines.push(a.join(' ')) } as typeof log;
    const approve = keyApprover(join(tmpdir(), 'channels-no-such-dir', 'approval.key'), caught);
    expect(approve({ action: 'watch_merge', value: 'w1|h1|c1' })).toEqual({ unsigned: NO_APPROVAL_KEY });
    expect(NO_APPROVAL_KEY).toBe('approval key not installed: run agentctl update');
    expect(lines.join('\n')).toContain(NO_APPROVAL_KEY);
  });

  test('a companion that is not attached can neither send nor read through it', async () => {
    const fakes: FakeChannel[] = [];
    const w = world(fakeOpener(telegramFake, fakes));
    secrets(w, 'home-telegram', { 'telegram-owner.txt': '1001', 'telegram-bot-token.txt': '123:TEST' });
    const actor = run(TG, w);
    await actor.start();
    const sent = await actor.send('mallory', { op: 'post', conversation: '1001', thread: null, text: 'hi' });
    expect(sent.refused).toContain('not attached');
    expect(actor.query('mallory', { op: 'botIn', conversation: '1001' })).rejects.toThrow('not attached');
  });
});

describe('a shared WhatsApp channel: Leafy and Sage on their own triggers', () => {
  const WA: Channel = {
    id: 'home-whatsapp',
    app: 'whatsapp',
    owner: 'sam',
    label: 'Home',
    attach: [attach('leafy', { default: true, triggers: ['/leafy'] }), attach('sage', { triggers: ['/sage'] })],
  };

  async function open(hooks: Hooks = NO_HOOKS): Promise<[ChannelActor, World, WhatsappTransport, FakeChannel]> {
    const fakes: FakeChannel[] = [];
    const w = world(fakeOpener(whatsappFake, fakes), hooks);
    secrets(w, 'home-whatsapp', {
      'whatsapp-gowa.env': `APP_BASIC_AUTH=companion:secret\nWHATSAPP_WEBHOOK_SECRET=${SECRET}\n`,
    });
    const actor = run(WA, w);
    await actor.start();
    const fake = fakes[0] as FakeChannel;
    return [actor, w, fake.transport as WhatsappTransport, fake];
  }

  async function ownerSays(wa: WhatsappTransport, text: string): Promise<void> {
    await wa.handleEvent(event('message', payload(text)));
    await settled();
  }

  test('each trigger reaches its own companion, only once; a message for nobody reaches nobody', async () => {
    const [actor, w, wa] = await open();
    expect(actor.status().state).toBe('live');
    await ownerSays(wa, '/sage review the PR');
    await ownerSays(wa, '/leafy what is on today');
    expect(w.sink.messages()).toEqual([
      { companion: 'sage', text: 'review the PR' },
      { companion: 'leafy', text: 'what is on today' },
    ]);
    await ownerSays(wa, 'a note to self');
    expect(w.sink.messages()).toHaveLength(2);
  });

  test("each reply carries exactly one signature, its own companion's", async () => {
    const [actor, , wa, fake] = await open();
    await ownerSays(wa, '/sage review the PR');
    await ownerSays(wa, '/leafy what is on today');
    const post = (text: string) => ({ op: 'post' as const, conversation: OWNER, thread: null, text });
    expect((await actor.send('sage', post('Two comments.'))).refused).toBeNull();
    expect((await actor.send('leafy', post('Three meetings.'))).refused).toBeNull();
    const sent = fake.sent();
    expect(sent).toContain('*Sage:* Two comments.');
    expect(sent).toContain('*Leafy:* Three meetings.');
    for (const s of sent) expect(s.match(/\*[^*\n]+:\* /g)).toHaveLength(1);
    expect(sent.some((s) => s.includes('Home'))).toBe(false);
  });

  test('its own sends coming back from WhatsApp are never heard again, known by their ids', async () => {
    const [actor, w, wa] = await open();
    await ownerSays(wa, '/leafy ask Sage');
    // Leafy's answer names Sage's trigger: were it taken for the owner's message, Sage would get it
    const sent = await actor.send('leafy', {
      op: 'post',
      conversation: OWNER,
      thread: null,
      text: '/sage please check',
    });
    expect(sent.refused).toBeNull();
    const id = wa.sent.at(-1) ?? '';
    expect(id).not.toBe('');
    const before = w.sink.messages().length;
    await wa.handleEvent(event('message', payload('*Leafy:* /sage please check', { id })));
    await wa.handleEvent(event('message', payload('/sage please check', { id })));
    await settled();
    expect(w.sink.messages()).toHaveLength(before);
  });

  test("a person's message that starts like a signature is still theirs, and is delivered", async () => {
    const [actor, w, wa] = await open();
    await ownerSays(wa, '/sage review the PR');
    await actor.send('sage', { op: 'post', conversation: OWNER, thread: null, text: 'Two comments.' });
    const sageId = wa.sent.at(-1) ?? '';
    // replies to Sage's message (so calls), written like its signature and like the channel's
    for (const text of ['*Sage:* you missed one', 'Sage: and this one', '*Home:* thanks']) {
      await wa.handleEvent(event('message', payload(text, { replied_to_id: sageId })));
    }
    await settled();
    expect(
      w.sink
        .messages()
        .slice(-3)
        .map((m) => m.companion),
    ).toEqual(['sage', 'sage', 'sage']);
    expect(
      w.sink
        .messages()
        .slice(-3)
        .map((m) => m.text)
        .join('|'),
    ).toContain('you missed one');
  });

  test("a reply in Sage's thread goes back to Sage", async () => {
    const [actor, w, wa] = await open();
    await ownerSays(wa, '/sage review the PR');
    const sent = await actor.send('sage', { op: 'post', conversation: OWNER, thread: null, text: 'Two comments.' });
    await actor.heard({
      channel: OWNER,
      ts: 'NEXT1',
      thread: sent.ts,
      user: wa.ctx.policy.owner(),
      text: 'thanks',
      raw_text: 'thanks',
      files: [],
      mentioned: false,
      dm: true,
      bot: false,
      native: null,
    });
    expect(w.sink.messages().at(-1)).toEqual({ companion: 'sage', text: 'thanks' });
  });

  test('the floor holds whatever a companion asks: no chat that never wrote', async () => {
    const [actor] = await open();
    const stranger = await actor.send('leafy', {
      op: 'post',
      conversation: '966511111111@s.whatsapp.net',
      thread: null,
      text: 'hello there',
    });
    expect(stranger.refused).toContain('only in a chat that wrote');
  });

  test("a companion's beforeSend hook may refuse a send, but none can loosen the floor", async () => {
    const hooks: Hooks = {
      ask: (base, asked) => {
        const ask: HookAsk = asked;
        if (base !== 'http://leafy' || ask.hook !== 'beforeSend') return Promise.resolve(null);
        const { send } = ask;
        const answer =
          send.op === 'post' && send.text.includes('secret')
            ? { hook: 'beforeSend' as const, send: null, refused: 'not sent: Leafy keeps that' }
            : { hook: 'beforeSend' as const, send, refused: null };
        return Promise.resolve(answer as never);
      },
    };
    const [actor, , , fake] = await open(hooks);
    actor.channel = {
      ...actor.channel,
      attach: actor.channel.attach.map((a) => (a.companion === 'leafy' ? { ...a, hooks: 'http://leafy' } : a)),
    };
    const kept = await actor.send('leafy', { op: 'post', conversation: OWNER, thread: null, text: 'the secret' });
    expect(kept.refused).toBe('not sent: Leafy keeps that');
    const allowed = await actor.send('leafy', {
      op: 'post',
      conversation: '966511111111@s.whatsapp.net',
      thread: null,
      text: 'allowed by the hook',
    });
    expect(allowed.refused).toContain('only in a chat that wrote');
    expect(fake.sent().some((s) => s.includes('the secret') || s.includes('allowed by the hook'))).toBe(false);
  });
});

describe('the service and its API: attach and detach live', () => {
  const KEYS = {
    control: 'c'.repeat(32),
    companions: new Map([
      ['leafy', 'l'.repeat(32)],
      ['sage', 's'.repeat(32)],
    ]),
  };

  // a channel on the owner's own account, which companions share through trigger words
  const SELF: Channel = { ...SLACK, id: 'home-self', app: 'whatsapp' };

  // the service as the tests drive it: its actors, and apply and stop as promises
  interface Svc {
    get: (id: string) => ChannelActor;
    apply: (list: readonly Channel[]) => Promise<void>;
    stop: () => Promise<void>;
  }

  function serviceOf(w: World, runtime: ConstructorParameters<typeof ChannelActor>[1]): [Svc, FastifyInstance] {
    const features = featuresOf(w.memory.db, runtime);
    const app = Fastify({ logger: false });
    features.controller.routes(app, () => KEYS);
    apps.push(app);
    const svc: Svc = {
      get: (id) => {
        const actor = features.service.actors.get(id);
        if (!actor) throw new Error(`no channel ${id}`);
        return actor;
      },
      apply: (list) => Effect.runPromise(features.service.apply(list)),
      stop: () => Effect.runPromise(features.service.stop()),
    };
    return [svc, app];
  }

  function service(): [Svc, FastifyInstance, Script, World] {
    const [open, s] = scripted();
    const w = world(open);
    secrets(w, 'home-slack', SLACK_SECRETS);
    secrets(w, 'home-self', { 'whatsapp-gowa.env': 'APP_BASIC_AUTH=channels:x\n' });
    const [svc, app] = serviceOf(w, w.deps);
    return [svc, app, s, w];
  }

  const bearer = (key: string): Record<string, string> => ({ authorization: `Bearer ${key}` });
  const applying = (app: FastifyInstance, channels: Channel[]) =>
    app.inject({ method: 'POST', url: '/api/channels/apply', headers: bearer(KEYS.control), payload: { channels } });

  test('applying attaches Sage to a running channel at once, without reconnecting; detaching stops its routing', async () => {
    const [svc, app] = service();
    expect((await applying(app, [SELF])).statusCode).toBe(200);
    const actor = svc.get('home-self');
    running.push(actor);
    expect(actor.status().state).toBe('live');
    const shared = { ...SELF, attach: [...SELF.attach, attach('sage', { triggers: ['/sage'], access: ['U_OWNER'] })] };
    expect((await applying(app, [shared])).statusCode).toBe(200);
    expect(svc.get('home-self')).toBe(actor);
    expect(await actor.heard(slackMessage('/sage look', { channel: 'C_TEAM', ts: '1.1' }))).toBe('sage');
    expect((await applying(app, [SELF])).statusCode).toBe(200);
    // Sage never gets it again; the channel's only companion hears everything once more
    expect(await actor.heard(slackMessage('/sage look', { channel: 'C_TEAM', ts: '1.2' }))).toBe('leafy');
    const list = await app.inject({
      method: 'GET',
      url: '/api/channels',
      headers: bearer(KEYS.companions.get('sage') ?? ''),
    });
    expect(list.json()).toEqual([]);
    await svc.stop();
  });

  test('a bot channel moved to Sage: Leafy gives up its threads there, Sage hears everything and gets the directory', async () => {
    const [svc, app, , w] = service();
    expect((await applying(app, [SLACK])).statusCode).toBe(200);
    const actor = svc.get('home-slack');
    running.push(actor);
    w.deps.conversations.own('home-slack', 'C_TEAM', '1.1', 'leafy');
    const told: string[][] = [];
    spyOn(actor, 'tellDirectory').mockImplementation(() => {
      told.push(actor.channel.attach.map((a) => a.companion));
      return Promise.resolve();
    });
    expect((await applying(app, [{ ...SLACK, attach: [attach('sage', { default: true })] }])).statusCode).toBe(200);
    expect(svc.get('home-slack')).toBe(actor);
    expect(w.deps.conversations.ownerOf('home-slack', 'C_TEAM', '1.1')).toBeNull();
    expect(await actor.heard(slackMessage('and this?', { channel: 'C_TEAM', ts: '1.2', thread: '1.1' }))).toBe('sage');
    expect(told).toEqual([['sage']]);
    await svc.stop();
  });

  test('each attached companion has a send worker of its own on the channel, made and closed as it attaches or moves', async () => {
    const [open] = scripted();
    const w = world(open);
    secrets(w, 'home-slack', SLACK_SECRETS);
    secrets(w, 'home-self', { 'whatsapp-gowa.env': 'APP_BASIC_AUTH=channels:x\n' });
    const workers: { channel: string; companion: string; closed: boolean }[] = [];
    const [svc] = serviceOf(w, {
      ...w.deps,
      worker: (actor, companion) => {
        const it = { channel: actor.channel.id, companion, closed: false };
        workers.push(it);
        return {
          close: () => {
            it.closed = true;
            return Promise.resolve();
          },
        } as unknown as Worker;
      },
    });
    const live = (): string[] => workers.filter((x) => !x.closed).map((x) => `${x.channel}/${x.companion}`);
    await svc.apply([SLACK, SELF]);
    running.push(svc.get('home-slack'), svc.get('home-self'));
    expect(live()).toEqual(['home-slack/leafy', 'home-self/leafy']);
    const shared = { ...SELF, attach: [...SELF.attach, attach('sage', { triggers: ['/sage'], access: ['U_OWNER'] })] };
    await svc.apply([SLACK, shared]);
    expect(live()).toEqual(['home-slack/leafy', 'home-self/leafy', 'home-self/sage']);
    // the bot channel moved to sage: leafy's queue there is no longer read, so it can't send there
    await svc.apply([{ ...SLACK, attach: [attach('sage', { default: true })] }, shared]);
    expect(live()).toEqual(['home-self/leafy', 'home-self/sage', 'home-slack/sage']);
    await svc.apply([]);
    expect(live()).toEqual([]);
    await svc.stop();
  });

  test('a channel sends its queued sends one at a time', async () => {
    const [scriptedOpen, s] = scripted();
    let going = 0;
    let most = 0;
    const open: Opener = async (ctx) => ({
      ...(await scriptedOpen(ctx)),
      post: async (_c: string, _t: string | null, text: string) => {
        most = Math.max(most, ++going);
        await Bun.sleep(20);
        going--;
        s.posts.push(text);
        return `${s.posts.length}.0`;
      },
    });
    const w = world(open);
    secrets(w, 'home-slack', SLACK_SECRETS);
    const actor = run(SLACK, w);
    await actor.start();
    const post = (text: string): Send => ({ op: 'post', conversation: 'C_TEAM', thread: null, text });
    const sent = await Promise.all([actor.sendQueued('leafy', post('one')), actor.sendQueued('leafy', post('two'))]);
    expect(sent.map((x) => x.refused)).toEqual([null, null]);
    expect(s.posts).toHaveLength(2);
    expect(most).toBe(1);
  });

  test("a send over the channel's minute is held for its turn and goes then, in the order asked", async () => {
    const [open, s] = scripted();
    const w = world(open);
    secrets(w, 'home-slack', SLACK_SECRETS);
    const actor = run(SLACK, w);
    await actor.start();
    const post = (text: string): Send => ({ op: 'post', conversation: 'D_OWNER', thread: null, text });
    for (let i = 0; i < PER_MINUTE; i++) {
      const sent = await actor.sendQueued('leafy', post(`m${i}`), { id: `m${i}`, started: 1 });
      expect(sent.refused).toBeNull();
    }
    const late = ['a', 'b', 'c'];
    const turns: number[] = [];
    for (const text of late) {
      const held = await actor.sendQueued('leafy', post(text), { id: text, started: 1 }).catch((e: unknown) => e);
      expect(held).toBeInstanceOf(Held);
      turns.push((held as Held).until);
    }
    expect(s.posts).toHaveLength(PER_MINUTE); // none of them went
    expect(turns).toEqual(turns.toSorted((x, y) => x - y));
    setSystemTime(new Date(Math.max(...turns)));
    for (const text of late) {
      const sent = await actor.sendQueued('leafy', post(text), { id: text, started: 2 });
      expect(sent.refused).toBeNull();
    }
    expect(s.posts.slice(PER_MINUTE)).toEqual(late);
  });

  test('a send held too often is refused for the rate as before, and a new conversation over its cap is never held', async () => {
    const [open, s] = scripted();
    const w = world(open);
    secrets(w, 'home-slack', SLACK_SECRETS);
    const actor = run(SLACK, w);
    await actor.start();
    const post = (conversation: string, text: string): Send => ({ op: 'post', conversation, thread: null, text });
    for (let i = 0; i < 5; i++) {
      const sent = await actor.sendQueued('leafy', post(`C_${i}`, 'hi'), { id: `n${i}`, started: 1 });
      expect(sent.refused).toBeNull();
    }
    const fresh = await actor.sendQueued('leafy', post('C_MORE', 'hi'), { id: 'more', started: 1 });
    expect(fresh.refused).toContain('new conversations');
    for (let i = 5; i < PER_MINUTE; i++)
      await actor.sendQueued('leafy', post('D_OWNER', `m${i}`), { id: `m${i}`, started: 1 });
    const tired = await actor.sendQueued('leafy', post('D_OWNER', 'again'), { id: 'again', started: HOLD_TRIES + 1 });
    expect(tired.refused).toContain('messages a minute');
    expect(s.posts).not.toContain('again');
    // a send that is no job of the queue (no id) is refused too
    expect((await actor.send('leafy', post('D_OWNER', 'direct'))).refused).toContain('messages a minute');
  });

  test('a trigger collision is refused whole, and nothing changes', async () => {
    const [svc, app] = service();
    await svc.apply([SELF]);
    running.push(svc.get('home-self'));
    const bad = { ...SELF, attach: [...SELF.attach, attach('sage', { triggers: ['/leafy'] })] };
    const res = await applying(app, [bad]);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'home-self: /leafy would address both leafy and sage' });
    expect(svc.get('home-self').channel.attach.map((a) => a.companion)).toEqual(['leafy']);
    await svc.stop();
  });

  test('a bot channel refuses a second companion and a trigger word, and nothing changes', async () => {
    const [svc, app] = service();
    await svc.apply([SLACK]);
    running.push(svc.get('home-slack'));
    const two = await applying(app, [{ ...SLACK, attach: [...SLACK.attach, attach('sage')] }]);
    expect(two.statusCode).toBe(409);
    expect(two.json()).toEqual({
      error: 'home-slack: a Slack channel signs in as its own bot, so it holds one companion (leafy, sage)',
    });
    const worded = await applying(app, [{ ...SLACK, attach: [attach('leafy', { triggers: ['/leafy'] })] }]);
    expect(worded.statusCode).toBe(409);
    expect(svc.get('home-slack').channel.attach).toEqual(SLACK.attach);
    await svc.stop();
  });

  test("a companion's key reads, sets policy and lists only where it is attached, and loses them once moved off", async () => {
    const [svc, app] = service();
    await svc.apply([SLACK]);
    running.push(svc.get('home-slack'));
    const as = (who: string, url: string, payload: object) =>
      app.inject({ method: 'POST', url, headers: bearer(KEYS.companions.get(who) ?? ''), payload });
    const read = { channel: 'home-slack', query: { op: 'directory' } };
    const policy = { channel: 'home-slack', policy: { access: [], dryRun: false } };
    expect((await as('leafy', '/api/channels/query', read)).statusCode).toBe(200);
    expect((await as('sage', '/api/channels/query', read)).statusCode).toBe(409);
    expect((await as('sage', '/api/channels/policy', policy)).statusCode).toBe(409);
    await svc.apply([{ ...SLACK, attach: [attach('sage', { default: true })] }]);
    expect((await as('leafy', '/api/channels/query', read)).statusCode).toBe(409);
    expect((await as('leafy', '/api/channels/policy', policy)).statusCode).toBe(409);
    const listed = await app.inject({
      method: 'GET',
      url: '/api/channels',
      headers: bearer(KEYS.companions.get('leafy') ?? ''),
    });
    expect(listed.json()).toEqual([]);
    expect((await as('sage', '/api/channels/query', read)).statusCode).toBe(200);
    // another person's companion has no key on this person's service at all
    const stranger = await app.inject({
      method: 'POST',
      url: '/api/channels/query',
      headers: bearer('o'.repeat(32)),
      payload: read,
    });
    expect(stranger.statusCode).toBe(401);
    await svc.stop();
  });

  test("keys: none is refused, a companion's key sees only its channels and can't apply or control", async () => {
    const [svc, app] = service();
    await svc.apply([SLACK]);
    running.push(svc.get('home-slack'));
    expect((await app.inject({ method: 'GET', url: '/api/channels' })).statusCode).toBe(401);
    const leafy = bearer(KEYS.companions.get('leafy') ?? '');
    const mine = await app.inject({ method: 'GET', url: '/api/channels', headers: leafy });
    expect(mine.json()).toMatchObject([{ id: 'home-slack', state: 'live', attached: ['leafy'] }]);
    const control = await app.inject({
      method: 'POST',
      url: '/api/channels/control',
      headers: leafy,
      payload: { channel: 'home-slack', event: 'PAUSE' },
    });
    expect(control.statusCode).toBe(403);
    const paused = await app.inject({
      method: 'POST',
      url: '/api/channels/control',
      headers: bearer(KEYS.control),
      payload: { channel: 'home-slack', event: 'PAUSE' },
    });
    expect(paused.json()).toMatchObject({ state: 'paused' });
    const illegal = await app.inject({
      method: 'POST',
      url: '/api/channels/control',
      headers: bearer(KEYS.control),
      payload: { channel: 'home-slack', event: 'PAUSE' },
    });
    expect(illegal.statusCode).toBe(409);
    await svc.stop();
  });
});
