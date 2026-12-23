// The channels MCP server against a fake host: each tool is the request it should be, the bot/self rules are kept
// before anything reaches the host, waits end with a reason, and only the agent's own chats get the tools.
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PoolAccount } from '@agentlab/core/accounts';
import { THREAD_HEADER } from '@agentlab/core/mcp';
import { HOUR_MS, MINUTE_MS } from '@agentlab/platform/utils/time';
import { REQUESTS_DIR, RESULTS_DIR, type ChannelRequest, type Result } from '@agentlab/platform/requests';
import { ChannelsMcp } from '#backend/src/features/channels/mcp.ts';
import { ChannelTools, fileAsk, type Ask } from '#backend/src/features/channels/utils/channel-tools.ts';
import { botMade } from '#backend/src/features/companions/utils/records.ts';
import { newChannelId } from '#backend/src/features/channels/utils/setup.ts';
import * as companions from '#backend/src/features/companions/utils/records.ts';
import { Effect, Layer } from 'effect';
import { AgentCtx } from '#backend/src/core/agent-ctx.ts';
import { Runner } from '#backend/src/core/runner.ts';
import Fastify from 'fastify';
import { chats } from '#tests/support/accounts/tables.ts';
import { ChatsService } from '#backend/src/features/chats/index.ts';
import { agentLinkOf } from '#tests/support/accounts/layers.ts';
import { DocketMcpController, DocketMcpRegisterService } from '#backend/src/features/docket-mcp/index.ts';
import { Database, MIGRATIONS, openDatabase } from '#backend/src/core/database.ts';
import { testCtx, type TestCtx } from '#tests/support/accounts/agent.ts';

interface Row {
  id: string;
  app: string;
  label: string;
  state: string | null;
  reason: string | null;
  detail: string;
  linking: { state: string; code: string; qr: string; error: string } | null;
  attached: {
    companion: string;
    yours: boolean;
    name: string;
    default: boolean;
    triggers: string[];
    access: string[];
  }[];
  secrets: Record<string, boolean>;
}

const row = (over: Partial<Row>): Row => ({
  id: 'work-slack',
  app: 'slack',
  label: 'Work',
  state: 'live',
  reason: null,
  detail: '',
  linking: null,
  attached: [],
  secrets: {},
  ...over,
});

// The host as the tools see it: their owner's channels, and every request they made.
class FakeHost {
  rows: Row[] = [];
  asked: ChannelRequest[] = [];
  answer: (r: ChannelRequest) => Partial<Result> = () => ({});

  ask: Ask = (request) => {
    this.asked.push(request);
    const base = { id: request.id, action: request.action, companion: '', channel: request.channel, at: 1 };
    if (request.action === 'channel-list') return Promise.resolve({ ...base, ok: true, message: '', data: this.rows });
    return Promise.resolve({ ok: true, message: 'done', ...base, ...this.answer(request) });
  };

  changes(): Record<string, unknown>[] {
    return this.asked
      .filter((r) => r.action !== 'channel-list')
      .map((r) => {
        const { id: _id, at: _at, ...rest } = r;
        return rest;
      });
  }
}

const text = (out: { content: unknown[] }): string =>
  out.content
    .map((c) => ((c as { type: string }).type === 'text' ? (c as { text: string }).text : '[image]'))
    .join('\n');

const noSleep = (): Promise<void> => Promise.resolve();

test('create picks a fresh id from the label and says what comes next', async () => {
  const host = new FakeHost();
  const tools = new ChannelTools(host.ask, noSleep);
  const out = await tools.create('telegram', 'Phone Bot');
  expect(out.isError).toBeUndefined();
  const [made] = host.changes();
  expect(made).toMatchObject({ action: 'channel-create', app: 'telegram', label: 'Phone Bot' });
  expect(made?.channel).toMatch(/^phone-bot-[0-9a-f]{4}$/);
  expect(text(out)).toContain('telegram-bot-token.txt');
  expect(newChannelId('9 lives', 'slack', 'abcd')).toBe('slack-9-lives-abcd');
  expect((await tools.create('irc', 'x')).isError).toBe(true);
});

test('a bot channel takes one companion and no triggers; a self channel shares with triggers', async () => {
  const host = new FakeHost();
  host.rows = [
    row({ id: 'work-slack', attached: [] }),
    row({
      id: 'taken-slack',
      attached: [{ companion: 'leafy', yours: true, name: 'Leafy', default: true, triggers: [], access: [] }],
    }),
    row({
      id: 'my-whatsapp',
      app: 'whatsapp',
      attached: [{ companion: 'leafy', yours: true, name: 'Leafy', default: true, triggers: ['/leafy'], access: [] }],
    }),
  ];
  const made: string[] = [];
  const tools = new ChannelTools(host.ask, noSleep, undefined, (name) => made.push(name));
  expect(text(await tools.attach('work-slack', 'scout', { triggers: ['/scout'] }))).toContain('no trigger words');
  expect(text(await tools.attach('taken-slack', 'scout', {}))).toContain('one companion per bot channel');
  expect((await tools.attach('work-slack', 'scout', { access: ['U0X'] })).isError).toBeUndefined();
  expect((await tools.attach('my-whatsapp', 'scout', { triggers: ['/scout'] })).isError).toBeUndefined();
  expect(text(await tools.attach('my-whatsapp', 'scout', { triggers: ['scout'] }))).toContain('a trigger is a /');
  // the same five-word limit as the hub, agentctl and the request files
  const six = ['/a', '/b', '/c', '/d', '/e', '/f'];
  expect(text(await tools.attach('my-whatsapp', 'scout', { triggers: six }))).toContain('Five trigger words at most.');
  expect(text(await tools.move('my-whatsapp', 'scout'))).toContain('attach and detach');
  expect((await tools.move('taken-slack', 'scout')).isError).toBeUndefined();
  expect((await tools.rename('work-slack', 'Day job')).isError).toBeUndefined();
  expect((await tools.detach('my-whatsapp', 'scout')).isError).toBeUndefined();
  expect(text(await tools.attach('gone', 'scout', {}))).toContain("not one of your owner's channels");
  expect(host.changes()).toEqual([
    {
      channel: 'work-slack',
      action: 'channel-attach',
      companion: 'scout',
      name: '',
      default: true,
      triggers: [],
      access: ['U0X'],
    },
    {
      channel: 'my-whatsapp',
      action: 'channel-attach',
      companion: 'scout',
      name: '',
      default: false,
      triggers: ['/scout'],
      access: [],
    },
    { channel: 'taken-slack', action: 'channel-move', companion: 'scout' },
    { channel: 'work-slack', action: 'channel-rename', label: 'Day job' },
    { channel: 'my-whatsapp', action: 'channel-detach', companion: 'scout' },
  ]);
  expect(made).toEqual(['scout', 'scout', 'scout']); // each attach and move the host made
});

test("the host's refusal is the tool's error, word for word", async () => {
  const host = new FakeHost();
  host.answer = () => ({ ok: false, message: "their-slack is not one of your owner's channels" });
  const made: string[] = [];
  const tools = new ChannelTools(host.ask, noSleep, undefined, (name) => made.push(name));
  expect((await tools.move('their-slack', 'scout')).isError).toBe(true);
  expect(made).toEqual([]);
  const out = await tools.rename('their-slack', 'Mine');
  expect(out.isError).toBe(true);
  expect(text(out)).toBe("their-slack is not one of your owner's channels");
  expect(text(await tools.people('their-slack'))).toBe("their-slack is not one of your owner's channels");
});

test('wait_live ends live, or with what the channel waits on', async () => {
  const host = new FakeHost();
  const tools = new ChannelTools(host.ask, noSleep);
  host.rows = [row({ state: 'live' })];
  expect(text(await tools.waitLive('work-slack'))).toContain('work-slack is live.');
  host.rows = [row({ state: 'unconfigured', secrets: { 'owner.txt': true, 'bot-token.txt': true } })];
  expect(text(await tools.waitLive('work-slack'))).toContain('waits for its secrets: app-token.txt');
  host.rows = [row({ state: 'failed', reason: 'token_revoked', detail: 'invalid_auth' })];
  expect(text(await tools.waitLive('work-slack'))).toContain('failed (token_revoked)');
  host.rows = [row({ id: 'wa', app: 'whatsapp', state: 'pairing' })];
  expect(text(await tools.waitLive('wa'))).toContain('whatsapp_link');
  host.rows = [row({ state: 'connecting' })];
  let clock = 0;
  const ticking = new ChannelTools(
    host.ask,
    (ms) => {
      clock += ms;
      return Promise.resolve();
    },
    () => clock,
  );
  const out = await ticking.waitLive('work-slack', 5_000);
  expect(text(out)).toContain('not live yet');
  expect(clock).toBe(6_000); // polled every 3 s until past the timeout
});

test('whatsapp_link answers the pairing code, or the QR as an image', async () => {
  const host = new FakeHost();
  const tools = new ChannelTools(host.ask, noSleep);
  host.rows = [
    row({
      id: 'wa',
      app: 'whatsapp',
      state: 'pairing',
      linking: { state: 'code', code: 'ABCD-1234', qr: '', error: '' },
    }),
  ];
  expect(text(await tools.whatsappLink('wa', '+1 555 010 0000'))).toContain('Pairing code for wa: ABCD-1234');
  expect(host.changes()).toEqual([{ channel: 'wa', action: 'channel-link', phone: '+15550100000' }]);
  host.rows = [
    row({
      id: 'wa',
      app: 'whatsapp',
      state: 'pairing',
      linking: { state: 'qr', code: '', qr: 'data:image/png;base64,iVBORw0KGgo=', error: '' },
    }),
  ];
  const qr = await tools.whatsappLink('wa');
  expect(qr.content[1]).toEqual({ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' });
  expect(text(await tools.whatsappLink('wa', 'call me'))).toContain('country code');
});

test('people filters the directory by name', async () => {
  const host = new FakeHost();
  host.answer = () => ({
    message: '2 people on work-slack',
    data: {
      workspace: 'Example',
      owner: 'U0ME',
      people: [
        { id: 'U1', name: 'Ana' },
        { id: 'U2', name: 'Bo' },
      ],
    },
  });
  const out = await new ChannelTools(host.ask, noSleep).people('work-slack', 'an');
  expect(text(out)).toContain('"name": "Ana"');
  expect(text(out)).not.toContain('"Bo"');
});

test('usage tells each account in the pool its windows: percent used and left, and the reset, never a name', async () => {
  const now = Date.parse('2026-12-01T10:00:00Z');
  const account = (name: string, over: Partial<PoolAccount>): PoolAccount => ({
    name,
    provider: 'claude',
    disabled: false,
    current: false,
    problem: '',
    resting: '',
    windows: [],
    ...over,
  });
  const pool = [
    account('sam@example.com', {
      current: true,
      windows: [
        { label: '5 hours', used: 42.5, resetsAt: now + 2 * HOUR_MS + 10 * MINUTE_MS },
        { label: 'Week', used: 100, resetsAt: null },
      ],
    }),
    account('alex@example.com', { provider: 'codex', resting: 'near its limit' }),
  ];
  const tools = new ChannelTools(
    new FakeHost().ask,
    noSleep,
    () => now,
    undefined,
    () => Promise.resolve(pool),
  );
  const out = await tools.usage();
  expect(out.isError).toBeUndefined();
  const said = text(out);
  const data = JSON.parse(said.slice(said.indexOf('\n') + 1)) as {
    account: string;
    provider: string;
    current: boolean;
    state: string;
    windows: {
      label: string;
      usedPercent: number;
      leftPercent: number;
      resetsAt: string | null;
      resetsIn: string | null;
    }[];
  }[];
  const first = data.find((a) => a.account === 'account 1');
  expect(first?.windows.find((w) => w.label === '5 hours')).toEqual({
    label: '5 hours',
    usedPercent: 42.5,
    leftPercent: 57.5,
    resetsAt: '2026-12-01T12:10:00.000Z',
    resetsIn: '2h 10m',
  });
  expect(first?.windows.find((w) => w.label === 'Week')).toMatchObject({
    leftPercent: 0,
    resetsAt: null,
    resetsIn: null,
  });
  expect(data.find((a) => a.account === 'account 2')).toMatchObject({
    provider: 'codex',
    state: 'resting: near its limit',
  });
  expect(said).not.toContain('example.com');
  const none = await new ChannelTools(new FakeHost().ask, noSleep).usage();
  expect(text(none)).toContain('No accounts');
  const broken = await new ChannelTools(new FakeHost().ask, noSleep, undefined, undefined, () =>
    Promise.reject(new Error('proxy down')),
  ).usage();
  expect(broken.isError).toBe(true);
  expect(text(broken)).toContain('proxy down');
});

test('no tool takes a person, an owner or an agent: the host decides whose channels from where the request comes', async () => {
  const mcp = ChannelsMcp.make(new ChannelTools(new FakeHost().ask, noSleep));
  await Effect.runPromise(
    mcp.handle('t1', {
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    }),
  );
  const listed = (await Effect.runPromise(
    mcp.handle('t1', { jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  )) as unknown as {
    result: { tools: { name: string; inputSchema: { properties?: Record<string, unknown> } }[] };
  };
  const tools = listed.result.tools;
  expect(tools.map((t) => t.name).toSorted()).toEqual(
    [
      'apps',
      'attach',
      'create',
      'detach',
      'list',
      'move',
      'people',
      'rename',
      'status',
      'usage',
      'wait_live',
      'whatsapp_link',
    ].toSorted(),
  );
  for (const t of tools)
    for (const arg of Object.keys(t.inputSchema.properties ?? {}))
      expect(['owner', 'person', 'agent']).not.toContain(arg);
  const apps = (await Effect.runPromise(
    mcp.handle('t1', {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'apps', arguments: { companion: 'leafy', display_name: 'Leafy' } },
    }),
  )) as unknown as { result: { content: { text: string }[] } };
  const said = apps.result.content[0]?.text ?? '';
  expect(said).toContain('"account": "self"');
  expect(said).toContain('@BotFather');
  expect(said).not.toContain('whatsapp-gowa.env'); // agentctl's own
});

// --- the file round trip and the relay route ------------------------------------------------------------------

let ctx: TestCtx;
let close: () => void = () => undefined;
beforeAll(() => {
  ctx = testCtx();
});
afterEach(() => {
  close();
  close = () => undefined;
});
afterAll(() => {
  rmSync(ctx.env.home, { recursive: true, force: true });
});

test('a request is a private file in the home; its answer is read and removed', async () => {
  const home = ctx.env.home;
  const ask = fileAsk(home, async () => {
    const dir = join(home, REQUESTS_DIR);
    for (const f of readdirSync(dir)) {
      const r = JSON.parse(readFileSync(join(dir, f), 'utf8')) as ChannelRequest;
      rmSync(join(dir, f));
      mkdirSync(join(home, RESULTS_DIR), { recursive: true });
      const answer = {
        id: r.id,
        action: r.action,
        companion: '',
        channel: r.channel,
        ok: true,
        message: 'm',
        data: [],
        at: 1,
      };
      writeFileSync(join(home, RESULTS_DIR, f), JSON.stringify(answer));
    }
    await Promise.resolve();
  });
  const out = await ask({ id: '0000000000001-0000abcd', channel: '', at: 1, action: 'channel-list' }, 5_000);
  expect(out).toMatchObject({ ok: true, data: [] });
  expect(readdirSync(join(home, RESULTS_DIR))).toEqual([]);
  const none = await fileAsk(home, () => Promise.resolve())(
    { id: '0000000000002-0000abcd', channel: '', at: 1, action: 'channel-list' },
    1,
  );
  expect(none).toMatchObject({ ok: false });
  expect(readdirSync(join(home, REQUESTS_DIR))).toEqual([]); // never left for the host to take later
});

test("a companion's first channel names its bot in its record; a record with one keeps it", () => {
  const scout = companions.save(ctx, { name: 'Scout', handle: 'scout' });
  const kept = companions.save(ctx, { name: 'Kept', handle: 'kept', container: 'kept-bot' });
  botMade(ctx, 'scout');
  botMade(ctx, 'kept');
  botMade(ctx, 'nobody');
  expect(companions.find(ctx, scout.id)?.container).toBe('scout');
  expect(companions.ofContainer(ctx, 'scout')?.id).toBe(scout.id); // the bridge finds it so
  expect(companions.find(ctx, kept.id)?.container).toBe('kept-bot');
});

test("only the agent's own chats get the channels tools, with this agent's key", async () => {
  const runs = openDatabase(':memory:', MIGRATIONS.accounts);
  close = runs.close;
  runs.db
    .insert(chats)
    .values([
      { threadId: 't-companion', purpose: 'mention', personaId: 'companion-id', createdMs: 1 },
      { threadId: 't-recordless', purpose: 'bridge', companionId: 'stray-bot', createdMs: 1 },
    ])
    .run();
  const owners = Effect.runSync(
    ChatsService.pipe(Effect.provide(ChatsService.layer), Effect.provide(Database.layer(runs.db))),
  );
  const host = new FakeHost();
  const app = Fastify();
  const key = Effect.runSync(
    Effect.gen(function* setupRelay() {
      const registered = yield* DocketMcpRegisterService;
      const controller = yield* DocketMcpController;
      const made = yield* registered.ensureKey;
      yield* controller.register(
        app,
        owners,
        agentLinkOf(ctx, () => Promise.resolve()),
        ChannelsMcp.make(new ChannelTools(host.ask)),
      );
      return made;
    }).pipe(
      Effect.provide(
        Layer.mergeAll(DocketMcpRegisterService.layer, DocketMcpController.layer).pipe(
          Layer.provide(Layer.mergeAll(Layer.succeed(AgentCtx, ctx), Runner.layer(Effect))),
        ),
      ),
    ),
  );
  const call = (thread: string, auth = key, method = 'tools/call') =>
    app.inject({
      method: 'POST',
      url: '/mcp/channels',
      headers: { authorization: `Bearer ${auth}`, [THREAD_HEADER]: thread },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method,
        params: { name: 'list', arguments: {}, protocolVersion: '2025-06-18' },
      },
    });
  expect((await call('t-own', 'f'.repeat(64))).statusCode).toBe(401);
  // a companion's chat starts the server (no failed server in its chat) and is offered no tools
  const started = (await call('t-companion', key, 'initialize')).json<{ result: { serverInfo: { name: string } } }>();
  expect(started.result.serverInfo.name).toBe('channels');
  const listed = (await call('t-companion', key, 'tools/list')).json<{ result: { tools: unknown[] } }>();
  expect(listed.result.tools).toEqual([]);
  const companion = (await call('t-companion')).json<{ error: { message: string } }>();
  expect(companion.error.message).toContain("not a companion's");
  const recordless = (await call('t-recordless')).json<{ error: { message: string } }>();
  expect(recordless.error.message).toContain("not a companion's"); // a companion's bridge chat with no record is not the owner's
  const own = await call('t-own');
  expect(own.statusCode).toBe(200);
  expect(host.asked.map((r) => r.action)).toEqual(['channel-list']); // the companions' calls never reached the host
  await app.close();
});
