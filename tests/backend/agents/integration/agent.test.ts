// The Accounts app wired together on a real Valkey: what its routes and the Docket link refuse.
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { accounts } from '@agentlab/core/accounts';
import { bridge, health } from '@agentlab/core/bridge';
import { jobs } from '@agentlab/core/jobs';
import { connection } from '@agentlab/platform/queue';
import { Effect, Exit, Layer, Scope } from 'effect';
import { MIGRATIONS } from '#backend/src/core/database.ts';
import { openMigrated } from '#tests/support/migrated.ts';
import { Shutdown } from '#backend/src/core/stopping.ts';
import { accountsApp, accountsLayer, queuesOf } from '#backend/src/entry/accounts.ts';
import { AgentLinkAgentClient } from '#backend/src/features/agent-link/index.ts';
import { WatchesJobs } from '#backend/src/features/watches/index.ts';
import { testCtx, type TestCtx } from '#tests/support/accounts/agent.ts';

const socket = process.env['AGENTLAB_TEST_QUEUE'];
const closers: (() => Promise<void> | void)[] = [];

afterAll(async () => {
  for (const close of closers.toReversed()) await close();
});

// The Accounts app's services on a real Valkey, with the routes they serve and the Docket link's handlers.
async function agent(ctx: TestCtx = testCtx()) {
  // owned by sara@example.com
  const { db, close } = openMigrated(join(ctx.paths.state, 'runs.db'), MIGRATIONS.accounts);
  const queues = queuesOf(connection(socket));
  const scope = Scope.makeUnsafe();
  const services = await Effect.runPromise(Layer.buildWithScope(accountsLayer(ctx, db, queues), scope));
  const built = Effect.gen(function* built() {
    return {
      app: yield* accountsApp(queues),
      link: (yield* AgentLinkAgentClient).link,
      shutdown: yield* Shutdown,
      watches: yield* WatchesJobs,
    };
  });
  const { app, link, shutdown, watches } = await Effect.runPromise(built.pipe(Effect.provideContext(services)));
  closers.push(
    close,
    () => queues.agent.close(),
    () => queues.docket.close(),
    () => queues.index.close(),
    () => queues.watch.close(),
    () => queues.look.close(),
    () => Effect.runPromise(watches.closing),
    () => {
      shutdown.stop();
    },
    () => Effect.runPromise(Scope.close(scope, Exit.void)),
    () => app.close(),
  );
  return { ctx, app, link, queues };
}

// The hub's and the gate's key, which no companion has.
const OWNER = { 'x-accounts-key': 'hub-key' };

function keyed(ctx: TestCtx): TestCtx {
  mkdirSync(ctx.paths.bridgeKeys, { recursive: true });
  writeFileSync(ctx.paths.accountsKey, 'hub-key\n');
  writeFileSync(join(ctx.paths.bridgeKeys, 'leafy.key'), 'leafy-key\n');
  return ctx;
}

describe.skipIf(!socket)('the Accounts app', () => {
  test('a sign-in or connector named like an object property is no sign-in', async () => {
    const { app } = await agent(keyed(testCtx()));
    for (const p of ['toString', 'constructor', 'mcp-constructor', 'mcp-__proto__']) {
      const res = await app.inject({ method: 'GET', url: `/api/state?p=${p}`, headers: OWNER });
      expect(res.statusCode).toBe(404);
    }
    for (const [action, p] of [
      ['start', 'constructor'],
      ['send', 'toString'],
      ['mcp-add', 'constructor'],
      ['mcp-login', 'hasOwnProperty'],
    ]) {
      const payload = { action, p, text: 'x' };
      const res = await app.inject({ method: 'POST', url: '/api/act', payload, headers: OWNER });
      expect([action, p, res.statusCode]).toEqual([action, p, 400]);
    }
  });

  test("every owner route needs the hub's key, pairing and sessions too; a companion's key opens none", async () => {
    const { app } = await agent(keyed(testCtx()));
    const remoteAddress = '10.207.1.7'; // a companion on the agent's network
    const leafy = { 'x-agent-key': 'leafy-key' };
    const wrong = [{}, { 'x-accounts-key': 'leafy-key' }, { 'x-accounts-key': '' }, { 'x-agent-key': 'hub-key' }];
    for (const spec of Object.values(accounts)) {
      for (const headers of [...wrong, leafy]) {
        const res = await app.inject({ method: spec.method, url: spec.path, headers, remoteAddress });
        expect([spec.path, res.statusCode]).toEqual([spec.path, 403]);
      }
    }
    // the agent's jobs: the owner's job commands in a companion's chats too
    for (const spec of Object.values(jobs)) {
      for (const headers of wrong) {
        const res = await app.inject({ method: spec.method, url: spec.path, headers, remoteAddress });
        expect([spec.path, res.statusCode]).toEqual([spec.path, 403]);
      }
    }
    for (const headers of [leafy, OWNER]) {
      const listed = await app.inject({ method: 'GET', url: jobs.list.path, headers, remoteAddress });
      expect(listed.statusCode).toBe(200);
    }
    // pairing a device, with the key: past the key (the input is checked next)
    const pair = await app.inject({ method: 'POST', url: accounts.pair.path, headers: OWNER, payload: {} });
    expect(pair.statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: accounts.devices.path, remoteAddress })).statusCode).toBe(403);
    // what a companion and the edge ask with no Accounts key still answers
    expect((await app.inject({ method: 'GET', url: health.path, remoteAddress })).json()).toEqual({ ok: true });
    expect((await app.inject({ method: 'GET', url: '/', remoteAddress })).statusCode).toBe(404); // no hub address
    expect((await app.inject({ method: 'GET', url: '/browser', remoteAddress })).statusCode).toBe(503);
    const handovers = await app.inject({ method: 'GET', url: bridge.handovers.path, headers: leafy, remoteAddress });
    expect(handovers.json()).toEqual({ items: [] });
  });

  test("a mention someone other than the agent's owner wrote never starts its companions", async () => {
    const { link, queues } = await agent();
    const handlers = link.handlers;
    const input = {
      mentionId: 'm1',
      companion: 'maya',
      issue: {
        identifier: 'AGE-3',
        title: 'Flaky login test',
        body: '',
        url: 'https://hub.example/docket/AGE-3',
        board: { id: 'b1', key: 'AGE', name: 'Agentlab' },
        labels: [],
        priority: 2,
      },
      comment: {
        id: 'c1',
        body: '@maya look',
        by: { kind: 'person' as const, email: 'omar@example.com' },
        byName: 'Omar',
      },
    };
    expect(handlers?.runMention(input)).rejects.toMatchObject({ status: 403 });
    expect(await queues.docket.getJob('mention-m1')).toBeUndefined();
  });
});
