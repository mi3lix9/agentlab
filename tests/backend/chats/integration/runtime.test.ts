// The agent's runtime routes as the hub, the host and the companions call them: each decodes, asks T3 and answers in
// agentlab's shape; a T3 that was never run answers its empty values.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { runtime } from '@agentlab/core/runtime';
import { marked } from '@agentlab/platform/review/brief';
import { useContracts } from '@agentlab/platform/rpc/fastify';
import Fastify, { type FastifyInstance } from 'fastify';
import { chatsRoutesOf } from '#tests/support/accounts/layers.ts';
import { testCtx, type TestCtx } from '#tests/support/accounts/agent.ts';
import { writeMessages, writeRuns, writeThreads } from '#tests/support/accounts/t3-fixture.ts';

const stops: (() => unknown)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

async function served(ctx: TestCtx) {
  const app: FastifyInstance = Fastify();
  useContracts(app);
  const { runtime } = chatsRoutesOf(ctx, () => Promise.resolve([]));
  runtime.owner(app);
  runtime.companion(app);
  await app.ready();
  stops.push(() => app.close());
  const call = async (method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) => {
    const res = await app.inject({ method, url, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, body: res.json<Record<string, unknown>>() };
  };
  return { call };
}

describe('a T3 that never ran', () => {
  test('answers its empty values on every read', async () => {
    const { call } = await served(testCtx());
    expect(await call('GET', runtime.busy.path)).toEqual({ status: 200, body: { busy: false } });
    expect(await call('GET', runtime.inflight.path)).toEqual({ status: 200, body: { runs: [] } });
    expect(await call('GET', runtime.projects.path)).toEqual({ status: 200, body: { projects: [] } });
    expect(await call('GET', runtime.worktrees.path)).toEqual({ status: 200, body: { known: false, trees: {} } });
    const live = await call('GET', runtime.activity.path);
    expect(live.status).toBe(200);
    expect(live.body).toMatchObject({ environment: '', newest: '', running: 0 });
  });
});

describe('whether a chat is a review', () => {
  test('is true for a chat whose brief carries the review mark and for the chats it started, false for any other', async () => {
    const ctx = testCtx();
    mkdirSync(dirname(ctx.paths.t3Db), { recursive: true });
    const created = { updated: '2026-12-01T10:00:00.000Z', deleted: null, createdBy: 'mcp' };
    writeThreads(ctx.paths.t3Db, [
      { id: 'lead', ...created },
      { id: 'plain', ...created },
    ]);
    writeRuns(ctx.paths.t3Db, [], [['kid', 'lead']]);
    const at = '2026-12-01T10:00:00.000Z';
    writeMessages(ctx.paths.t3Db, [
      ['lead', at, marked('Review pull request example/repo#1')],
      ['kid', at, 'Disprove this'],
      ['plain', at, 'Fix the build'],
    ]);
    const { call } = await served(ctx);
    const review = (thread: string) => call('GET', `${runtime.review.path}?thread=${thread}`);
    expect(await review('lead')).toEqual({ status: 200, body: { review: true } });
    expect(await review('kid')).toEqual({ status: 200, body: { review: true } });
    expect(await review('plain')).toEqual({ status: 200, body: { review: false } });
    expect(await review('unknown')).toEqual({ status: 200, body: { review: false } });
    expect((await call('GET', runtime.review.path)).status).toBe(400);
  });
});

describe('the health check', () => {
  test('is down while T3 does not answer, up when it does', async () => {
    const ctx = testCtx();
    const { call } = await served(ctx);
    const t3 = Bun.serve({ port: 0, fetch: () => new Response('ok') });
    stops.push(() => t3.stop(true));
    const port = t3.port ?? 0;
    const url = `http://127.0.0.1:${port}`;
    await t3.stop(true);
    ctx.env.t3Url = url;
    expect(await call('GET', runtime.health.path)).toEqual({ status: 200, body: { up: false } });
    const again = Bun.serve({ port, fetch: () => new Response('ok') });
    stops.push(() => again.stop(true));
    expect(await call('GET', runtime.health.path)).toEqual({ status: 200, body: { up: true } });
  });
});

describe('a request the contract refuses', () => {
  test('a body that does not decode is 400, never asked of T3', async () => {
    const { call } = await served(testCtx());
    expect((await call('POST', runtime.addProject.path, { title: 1 })).status).toBe(400);
    expect((await call('POST', '/api/t3/settled', { thread: 't1', waitS: 99 })).status).toBe(400);
  });
});

describe('the reads of a companion', () => {
  test('route to T3 and answer, a missing default model as an empty one', async () => {
    const { call } = await served(testCtx());
    expect(await call('GET', '/api/t3/model')).toEqual({ status: 200, body: { model: '' } });
    expect(await call('POST', '/api/t3/read', { chats: [] })).toEqual({
      status: 200,
      body: { snapshots: {}, open: [] },
    });
    expect(await call('POST', '/api/t3/settled', { thread: 't1', waitS: 0 })).toMatchObject({ status: 200 });
  });

  test('a wait on chats that read the same answers unchanged once its time is up', async () => {
    const { call } = await served(testCtx());
    expect(await call('POST', '/api/t3/wait', { chats: [], waitS: 1 })).toEqual({
      status: 200,
      body: { changed: false },
    });
  });

  test('a wait is refused with no time to wait', async () => {
    const { call } = await served(testCtx());
    expect((await call('POST', '/api/t3/wait', { chats: [], waitS: 0 })).status).toBe(400);
  });
});
