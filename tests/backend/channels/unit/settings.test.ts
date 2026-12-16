// What the owner sets for a companion (which app is home, which are turned off, its features): kept on each attachment,
// refused by the service's own rules, told to the companion at once, and read and changed over the HTTP API. And the
// channels the cluster lists diffed into channels.db: what it drops goes with all its rows.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { Effect } from 'effect';
import Fastify, { type FastifyInstance } from 'fastify';
import type { SettingChange } from '@agentlab/core/channel-settings';
import type { Attachment, Channel, ChannelSetting, Inbound } from '@agentlab/core/channels';
import { logger } from '@agentlab/platform/log';
import { channelPolicy } from '#backend/src/features/channels/utils/context.ts';
import { NO_HOOKS } from '#backend/src/features/channels/utils/hooks.ts';
import { depsOf, featuresOf, openMemory, type Features, type Memory } from '#tests/backend/support/channels/db.ts';

const KEYS = {
  control: 'c'.repeat(32),
  companions: new Map([
    ['leafy', 'l'.repeat(32)],
    ['sage', 's'.repeat(32)],
  ]),
};
const bearer = (key: string): Record<string, string> => ({ authorization: `Bearer ${key}` });

const attach = (companion: string, more: Partial<Attachment> = {}): Attachment => ({
  companion,
  name: companion,
  default: false,
  triggers: [],
  access: [],
  hooks: null,
  ...more,
});

const channel = (id: string, app: Channel['app'], ...attachments: Attachment[]): Channel => ({
  id,
  app,
  owner: 'sam',
  label: id,
  attach: attachments,
});

// Leafy on Slack and on a shared WhatsApp channel with Sage; none has its secrets, so no transport opens
const SLACK = channel('leafy-slack', 'slack', attach('leafy', { default: true }));
const SHARED = channel(
  'shared-whatsapp',
  'whatsapp',
  attach('leafy', { default: true }),
  attach('sage', { triggers: ['/sage'] }),
);

interface Setup {
  features: Features;
  memory: Memory;
  app: FastifyInstance;
  hooks: FastifyInstance;
  events: [string, Inbound][];
  dir: string;
}

const made: Setup[] = [];
afterEach(async () => {
  for (const s of made.splice(0)) {
    await Effect.runPromise(s.features.service.stop());
    await s.app.close();
    await s.hooks.close();
    s.memory.close();
    rmSync(s.dir, { recursive: true, force: true });
  }
});

function setup(): Setup {
  const dir = mkdtempSync(join(tmpdir(), 'channels-settings-'));
  const memory = openMemory();
  const events: [string, Inbound][] = [];
  const sink = {
    deliver: (companion: string, inbound: Inbound): Promise<void> => {
      events.push([companion, inbound]);
      return Promise.resolve();
    },
  };
  const paths = { secrets: join(dir, 'secrets'), spool: join(dir, 'spool') };
  const runtime = depsOf(memory.db, { log: logger('settings-test', () => {}), sink, hooks: NO_HOOKS, paths });
  const features = featuresOf(memory.db, runtime);
  const app = Fastify({ logger: false });
  features.controller.routes(app, () => KEYS);
  const hooks = Fastify({ logger: false }); // its own server, as in main
  features.controller.webhooks(hooks);
  const s = { features, memory, app, hooks, events, dir };
  made.push(s);
  return s;
}

const apply = (s: Setup, list: Channel[]): Promise<void> => Effect.runPromise(s.features.service.apply(list));
const settings = (s: Setup, companion?: string): ChannelSetting[] => s.features.service.settings(companion);
const homes = (s: Setup, companion: string): string[] =>
  settings(s, companion)
    .filter((x) => x.home)
    .map((x) => x.channel);

describe('home and paused, on each attachment', () => {
  test("a companion's first apply seeds its home: its default channel's app, else the first", async () => {
    const s = setup();
    await apply(s, [SHARED, SLACK]);
    expect(homes(s, 'leafy')).toEqual(['leafy-slack']);
    expect(homes(s, 'sage')).toEqual(['shared-whatsapp']);
    await apply(s, [SHARED, SLACK]); // applying again keeps what is set
    expect(homes(s, 'leafy')).toEqual(['leafy-slack']);
  });

  test('home moves to the one app, paused turns an app off, and the companion is told each time', async () => {
    const s = setup();
    await apply(s, [SHARED, SLACK]);
    await Effect.runPromise(s.features.service.setting('leafy', 'whatsapp', { set: 'home' }, 'owner'));
    expect(homes(s, 'leafy')).toEqual(['shared-whatsapp']);
    await Effect.runPromise(s.features.service.setting('leafy', 'slack', { set: 'paused', paused: true }, 'owner'));
    expect(settings(s, 'leafy')).toEqual([
      { channel: 'leafy-slack', companion: 'leafy', app: 'slack', home: false, paused: true, features: {} },
      { channel: 'shared-whatsapp', companion: 'leafy', app: 'whatsapp', home: true, paused: false, features: {} },
    ]);
    const told = s.events.flatMap(([companion, e]) =>
      e.kind === 'setting' ? [[companion, e.channel, e.home, e.paused]] : [],
    );
    expect(told.slice(-2)).toEqual([
      ['leafy', 'leafy-slack', false, true],
      ['leafy', 'shared-whatsapp', true, false],
    ]);
    expect(settings(s, 'sage')[0]?.home).toBe(true); // another companion's are its own
  });

  test('it refuses an app the companion is not on, the home, a paused home and the last app', async () => {
    const s = setup();
    await apply(s, [SHARED, SLACK]);
    const change = (app: 'slack' | 'telegram' | 'whatsapp', c: SettingChange) =>
      Effect.runPromise(s.features.service.setting('leafy', app, c, 'owner').pipe(Effect.flip)).then((e) => e.message);
    expect(await change('telegram', { set: 'home' })).toBe('It is not on that app.');
    expect(await change('slack', { set: 'paused', paused: true })).toBe(
      'That is its home: make another app home first.',
    );
    await Effect.runPromise(s.features.service.setting('leafy', 'whatsapp', { set: 'paused', paused: true }, 'owner'));
    expect(await change('whatsapp', { set: 'home' })).toBe('Turn it on first: a paused app cannot be home.');
    expect(settings(s, 'leafy').map((x) => [x.app, x.paused])).toEqual([
      ['slack', false],
      ['whatsapp', true],
    ]);
    // sage is on one app only: that one cannot be turned off
    const only = await Effect.runPromise(
      s.features.service.setting('sage', 'whatsapp', { set: 'paused', paused: true }, 'owner').pipe(Effect.flip),
    );
    expect(only.message).toBe('That is its home: make another app home first.');
  });

  test('what is set survives a later apply, and goes with the attachment when it is removed', async () => {
    const s = setup();
    await apply(s, [SHARED, SLACK]);
    await Effect.runPromise(s.features.service.setting('leafy', 'whatsapp', { set: 'home' }, 'owner'));
    await apply(s, [{ ...SHARED, label: 'Renamed' }, SLACK]);
    expect(homes(s, 'leafy')).toEqual(['shared-whatsapp']);
    await apply(s, [{ ...SHARED, attach: [attach('sage')] }, SLACK]);
    expect(settings(s, 'leafy').map((x) => x.channel)).toEqual(['leafy-slack']);
    expect(homes(s, 'leafy')).toEqual(['leafy-slack']); // seeded again: it has one app left
  });
});

describe("a companion's features, on each attachment", () => {
  const feature = (s: Setup, companion: string, app: 'slack' | 'whatsapp', key: string, value: unknown) =>
    s.features.service.setting(companion, app, { set: 'feature', key, value }, 'owner');

  test('a value is kept on each attachment of the companion on the app, and the companion is told', async () => {
    const s = setup();
    await apply(s, [SHARED, SLACK]);
    await Effect.runPromise(feature(s, 'leafy', 'whatsapp', 'trigger', '/words'));
    await Effect.runPromise(feature(s, 'leafy', 'whatsapp', 'native', true));
    await Effect.runPromise(feature(s, 'leafy', 'whatsapp', 'native', false)); // the last value stays
    expect(settings(s, 'leafy').map((x) => [x.channel, x.features])).toEqual([
      ['leafy-slack', {}],
      ['shared-whatsapp', { native: false, trigger: '/words' }],
    ]);
    expect(settings(s, 'sage')[0]?.features).toEqual({}); // another companion's are its own
    const told = s.events.flatMap(([companion, e]) =>
      e.kind === 'setting' && e.channel === 'shared-whatsapp' ? [[companion, e.features]] : [],
    );
    expect(told.at(-1)).toEqual(['leafy', { native: false, trigger: '/words' }]);
  });

  test('it refuses a feature there is none of, and an app the companion is not on', async () => {
    const s = setup();
    await apply(s, [SHARED, SLACK]);
    const why = (app: 'slack' | 'telegram' | 'whatsapp', key: string) =>
      Effect.runPromise(
        s.features.service.setting('leafy', app, { set: 'feature', key, value: true }, 'owner').pipe(Effect.flip),
      ).then((e) => e.message);
    expect(await why('whatsapp', 'no_such')).toBe('There is no such feature.');
    expect(await why('telegram', 'native')).toBe('It is not on that app.');
    expect(settings(s).every((x) => Object.keys(x.features).length === 0)).toBe(true);
  });

  test('what is set survives a later apply and is the transport policy, else the default', async () => {
    const s = setup();
    await apply(s, [SHARED, SLACK]);
    const deps = depsOf(s.memory.db, {
      log: logger('t', () => {}),
      sink: { deliver: () => Promise.resolve() },
      hooks: NO_HOOKS,
      paths: { secrets: '', spool: '' },
    });
    const secrets = { optional: () => '', required: () => '' } as never;
    const policy = channelPolicy(deps, () => SLACK, secrets);
    expect(policy.feature('topics')).toBe(true); // the default
    expect(policy.feature('no_such')).toBeUndefined();
    await Effect.runPromise(feature(s, 'leafy', 'slack', 'topics', false));
    await apply(s, [SHARED, { ...SLACK, label: 'Renamed' }]);
    expect(policy.feature('topics')).toBe(false);
    expect(settings(s, 'leafy').find((x) => x.app === 'slack')?.features).toEqual({ topics: false });
  });

  test('a service that never had a value has no row, and carrying one over twice leaves one', async () => {
    const s = setup();
    await apply(s, [SHARED, SLACK]);
    expect(s.memory.db.all(sql`select count(*) as n from attachment_features`)).toEqual([{ n: 0 }]);
    for (let i = 0; i < 2; i += 1) await Effect.runPromise(feature(s, 'sage', 'whatsapp', 'trigger', '/s'));
    expect(s.memory.db.all(sql`select count(*) as n from attachment_features`)).toEqual([{ n: 1 }]);
  });
});

describe('the HTTP API', () => {
  test('the control key reads every attachment, a companion its own; setting is the control key only', async () => {
    const s = setup();
    await apply(s, [SHARED, SLACK]);
    const all = await s.app.inject({ method: 'GET', url: '/api/channels/settings', headers: bearer(KEYS.control) });
    expect(all.json<ChannelSetting[]>().map((x) => `${x.companion}/${x.channel}`)).toEqual([
      'leafy/leafy-slack',
      'leafy/shared-whatsapp',
      'sage/shared-whatsapp',
    ]);
    const own = await s.app.inject({
      method: 'GET',
      url: '/api/channels/settings',
      headers: bearer(KEYS.companions.get('sage') ?? ''),
    });
    expect(own.json<ChannelSetting[]>().map((x) => x.companion)).toEqual(['sage']);
    expect((await s.app.inject({ method: 'GET', url: '/api/channels/settings' })).statusCode).toBe(401);
    const payload = { companion: 'leafy', app: 'whatsapp', change: { set: 'home' }, by: 'owner' };
    const asCompanion = await s.app.inject({
      method: 'POST',
      url: '/api/channels/setting',
      headers: bearer(KEYS.companions.get('leafy') ?? ''),
      payload,
    });
    expect(asCompanion.statusCode).toBe(403);
    const done = await s.app.inject({
      method: 'POST',
      url: '/api/channels/setting',
      headers: bearer(KEYS.control),
      payload,
    });
    expect(done.statusCode).toBe(200);
    expect(homes(s, 'leafy')).toEqual(['shared-whatsapp']);
    const refused = await s.app.inject({
      method: 'POST',
      url: '/api/channels/setting',
      headers: bearer(KEYS.control),
      payload: { ...payload, app: 'telegram' },
    });
    expect([refused.statusCode, refused.json()]).toEqual([409, { error: 'It is not on that app.' }]);
  });

  test("GOWA's webhook answers 404 for a channel that is not a WhatsApp one the service runs", async () => {
    const s = setup();
    await apply(s, [SLACK]);
    for (const id of ['leafy-slack', 'nope', 'not a channel id!']) {
      const res = await s.hooks.inject({ method: 'POST', url: `/whatsapp/${encodeURIComponent(id)}`, payload: '{}' });
      expect(res.statusCode).toBe(404);
    }
  });
});

describe('channels.db follows the cluster', () => {
  test('a channel the cluster no longer lists goes with its attachments, threads, contacts and policy', async () => {
    const s = setup();
    await apply(s, [SHARED, SLACK]);
    const deps = depsOf(s.memory.db, {
      log: logger('t', () => {}),
      sink: { deliver: () => Promise.resolve() },
      hooks: NO_HOOKS,
      paths: { secrets: '', spool: '' },
    });
    deps.conversations.own('shared-whatsapp', 'C1', '1.1', 'sage');
    deps.conversations.heard('shared-whatsapp', 'C1');
    deps.policies.set('shared-whatsapp', 'sage', { access: ['U1'], dryRun: false }, 1);
    deps.channels.setFeature('sage', 'whatsapp', 'trigger', '/words', 'owner', 1);
    deps.store.put('shared-whatsapp', { key: 'value' });
    await apply(s, [SLACK]);
    const left = s.memory.db.all<Record<string, number>>(
      sql`select (select count(*) from threads) as threads, (select count(*) from contacts) as contacts,
        (select count(*) from policies) as policies, (select count(*) from policy_access) as access,
        (select count(*) from store) as store, (select count(*) from attachments) as attachments,
        (select count(*) from attachment_features) as features`,
    );
    expect(left).toEqual([{ threads: 0, contacts: 0, policies: 0, access: 0, store: 0, attachments: 1, features: 0 }]);
    expect(deps.conversations.ownerOf('shared-whatsapp', 'C1', '1.1')).toBeNull();
  });

  test('an attachment taken off a channel takes its threads and policy with it, and no one else’s', async () => {
    const s = setup();
    await apply(s, [SHARED]);
    const deps = depsOf(s.memory.db, {
      log: logger('t', () => {}),
      sink: { deliver: () => Promise.resolve() },
      hooks: NO_HOOKS,
      paths: { secrets: '', spool: '' },
    });
    deps.conversations.own('shared-whatsapp', 'C1', '1.1', 'leafy');
    deps.conversations.own('shared-whatsapp', 'C1', '2.2', 'sage');
    deps.policies.set('shared-whatsapp', 'leafy', { access: [], dryRun: true }, 1);
    deps.channels.setFeature('leafy', 'whatsapp', 'trigger', '/words', 'owner', 1);
    deps.channels.setFeature('sage', 'whatsapp', 'trigger', '/more', 'owner', 1);
    await apply(s, [{ ...SHARED, attach: [attach('sage')] }]);
    expect(deps.conversations.ownerOf('shared-whatsapp', 'C1', '1.1')).toBeNull();
    expect(deps.conversations.ownerOf('shared-whatsapp', 'C1', '2.2')).toBe('sage');
    expect(deps.policies.of('shared-whatsapp', 'leafy')).toBeNull();
    expect(deps.channels.featuresOf('shared-whatsapp', 'leafy')).toEqual({});
    expect(deps.channels.featuresOf('shared-whatsapp', 'sage')).toEqual({ trigger: '/more' });
  });

  test('a thread or policy for a companion that is not attached is refused by the database', () => {
    const memory = openMemory();
    const deps = depsOf(memory.db, {
      log: logger('t', () => {}),
      sink: { deliver: () => Promise.resolve() },
      hooks: NO_HOOKS,
      paths: { secrets: '', spool: '' },
    });
    deps.channels.sync([SLACK], 1);
    expect(() => {
      deps.conversations.own('leafy-slack', 'C1', '1.1', 'ghost');
    }).toThrow();
    expect(() => {
      deps.conversations.own('nowhere', 'C1', '1.1', 'leafy');
    }).toThrow();
    memory.close();
  });
});
