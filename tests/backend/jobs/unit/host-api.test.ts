// The host API for the hub (contracts/host.ts), in place of the watcher's requests/<action>~<target> files: ported from
// host/tests/test_host.py's Watch.test_hub_requests and the checks page_requests.allowed made.
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { client } from '@agentlab/core';
import { host as calls } from '@agentlab/core/host';
import { Effect, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';
import { HostApi } from '#backend/src/core/host-api.ts';
import { Http } from '#backend/src/core/http.ts';
import { hostApp, watchRuntime } from '#backend/src/entry/host.ts';
import type { Queues } from '#backend/src/features/jobs/utils/enqueue.ts';
import { fakeHost, me, write, type Fake } from '#tests/backend/support/host/helpers.ts';

const noQueues = { host: {}, 'host-requests': {}, 'host-chores': {}, 'host-network': {} } as unknown as Queues;
const runtimes: ReturnType<typeof watchRuntime>[] = [];

afterAll(async () => {
  await Promise.all(runtimes.map((r) => r.dispose()));
});

async function serverOf(): Promise<{ fake: Fake; server: FastifyInstance }> {
  const fake = fakeHost();
  fake.host.store.dump('containers.json', {
    at: 1,
    items: [
      {
        name: 'agentlab-hub-1',
        service: 'hub',
        stack: 'agentlab-hub',
        state: 'running',
        status: 'Up',
        image: 'h',
        created: '',
      },
      {
        name: 'coolify-proxy',
        service: 'proxy',
        stack: 'coolify',
        state: 'running',
        status: 'Up',
        image: 'c',
        created: '',
      },
      { name: 'someones-db', service: 'db', stack: '', state: 'running', status: 'Up', image: 'p', created: '' },
    ],
    stacks: [],
  });
  const services = watchRuntime(fake.host, noQueues, () => Promise.resolve());
  runtimes.push(services);
  return { fake, server: await Effect.runPromise(hostApp(noQueues, services)) };
}

async function call(server: FastifyInstance, method: 'GET' | 'POST', url: string, body?: object) {
  const res = await server.inject({ method, url, ...(body ? { payload: body } : {}) });
  return { status: res.statusCode, body: res.json<Record<string, unknown>>() };
}

describe('the hub asks the host', () => {
  test('health says when the watcher last looked', async () => {
    const { fake, server } = await serverOf();
    expect((await call(server, 'GET', '/api/host/health')).body).toEqual({ ok: true, checkedAt: null });
    fake.host.store.dump('usage.json', {
      at: 123, // usage.json keeps epoch seconds
      disks: {},
      people: {},
      units: {},
      pool: null,
      converts: {},
      images: [],
    });
    expect((await call(server, 'GET', '/api/host/health')).body).toEqual({ ok: true, checkedAt: 123_000 });
  });

  test('restart: only a container of a known stack, never Coolify’s own nor a stranger’s', async () => {
    const { fake, server } = await serverOf();
    expect(await call(server, 'POST', '/api/host/restart', { container: 'agentlab-hub-1' })).toEqual({
      status: 200,
      body: { ok: true, message: 'hub restarted' },
    });
    expect((await call(server, 'POST', '/api/host/restart', { container: 'coolify-proxy' })).status).toBe(404);
    expect((await call(server, 'POST', '/api/host/restart', { container: 'someones-db' })).status).toBe(404);
    expect((await call(server, 'POST', '/api/host/restart', { container: 'nope' })).status).toBe(404);
    expect(fake.calls.map((c) => c.cmd)).toEqual([['docker', 'restart', 'agentlab-hub-1']]);
    expect(fake.host.events.list(['restart'])[0]).toMatchObject({ title: 'hub restarted from the hub', ok: true });
  });

  test("logs: our stacks' and Coolify's, as text", async () => {
    const { fake, server } = await serverOf();
    fake.answer = () => ({ code: 0, out: 'line 1\nline 2' });
    const got = await call(server, 'POST', '/api/host/logs', { container: 'coolify-proxy' });
    expect(got.body['text']).toBe('line 1\nline 2');
    expect(fake.calls[0]?.cmd).toEqual(['docker', 'logs', '--tail', '400', '--timestamps', 'coolify-proxy']);
    expect((await call(server, 'POST', '/api/host/logs', { container: 'someones-db' })).status).toBe(404);
  });

  test('manage: a job for what the contract allows; a stack or companion the host does not know is refused', async () => {
    const { fake, server } = await serverOf();
    const ok = await call(server, 'POST', '/api/host/manage', {
      by: 'admin@example.com',
      job: { op: 'agent.set', id: 'omar', memory: '8G' },
    });
    expect(ok.status).toBe(200);
    expect(fake.enqueued).toEqual([
      { kind: 'manage', data: { job: { op: 'agent.set', id: 'omar', memory: '8g' }, by: 'admin@example.com' } },
    ]);
    const option = await call(server, 'POST', '/api/host/manage', {
      by: 'a',
      job: { op: 'agent.set', id: 'omar', memory: '--force' },
    });
    expect(option.status).toBe(400);
    const stack = await call(server, 'POST', '/api/host/manage', {
      by: 'a',
      job: { op: 'stack.deploy', stack: 'agentlab-hub' },
    });
    expect(stack.status).toBe(404); // no rendered compose file
    mkdirSync(join(fake.host.paths.compose, 'agentlab-hub'), { recursive: true });
    writeFileSync(join(fake.host.paths.compose, 'agentlab-hub', 'docker-compose.yml'), 'services: {}\n');
    expect(
      (await call(server, 'POST', '/api/host/manage', { by: 'a', job: { op: 'stack.deploy', stack: 'agentlab-hub' } }))
        .status,
    ).toBe(200);
    const stranger = await call(server, 'POST', '/api/host/manage', {
      by: 'a',
      job: { op: 'companion.remove', companion: 'ghost' },
    });
    expect(stranger.status).toBe(404);
    const known = await call(server, 'POST', '/api/host/manage', {
      by: 'a',
      job: { op: 'companion.remove', companion: 'helper' },
    });
    expect(known.status).toBe(200);
    expect(fake.enqueued.map((e) => (e.data as { job: { op: string } }).job.op)).toEqual([
      'agent.set',
      'stack.deploy',
      'companion.remove',
    ]);
  });

  test('a conversion retried, a rescan, events by kind, a peek, a job log', async () => {
    const { fake, server } = await serverOf();
    expect((await call(server, 'POST', '/api/host/convert', { by: 'a', disk: '../x' })).status).toBe(400);
    expect((await call(server, 'POST', '/api/host/convert', { by: 'a', disk: 'sara' })).status).toBe(200);
    expect(fake.enqueued.at(-1)).toEqual({ kind: 'convert', data: { disk: 'sara', by: 'a' } });
    expect((await call(server, 'POST', '/api/host/rescan', {})).body).toEqual({ ok: true });
    fake.host.events.record('alert', 'disk full');
    const events = (await call(server, 'GET', '/api/host/events?kinds=alert,deploy&limit=5')).body['events'];
    expect(events).toEqual([expect.objectContaining({ kind: 'alert', title: 'disk full' })]);
    expect((await call(server, 'GET', '/api/host/peek?disk=old')).body).toEqual({ peek: null });
    write(fake.host.store.path('peek', 'old.json'), JSON.stringify({ files: 3 }));
    expect((await call(server, 'GET', '/api/host/peek?disk=old')).body).toEqual({ peek: { files: 3 } });
    expect((await call(server, 'GET', '/api/host/jobs/log?id=../../etc/passwd')).status).toBe(400);
    expect((await call(server, 'GET', '/api/host/jobs/log?id=manage-1')).body).toEqual({ text: '' });
  });
});

test("the socket is the hub's group's only, 0660, and a typed client reaches it", async () => {
  const { fake, server } = await serverOf();
  mkdirSync(join(fake.host.paths.data, 'hub', 'data'), { recursive: true });
  writeFileSync(fake.host.paths.socket, 'left over');
  await Effect.runPromise(
    Effect.flatMap(Effect.service(HostApi), (api) => api.bind(fake.host.paths, server)).pipe(
      Effect.provide(HostApi.layer.pipe(Layer.provide(Http.layer))),
    ),
  );
  try {
    const st = statSync(fake.host.paths.socket);
    expect(st.isSocket()).toBe(true);
    expect(st.mode & 0o777).toBe(0o660);
    if (me === 0) expect(st.uid).toBe(0);
    const api = client(calls, { base: 'http://host', unix: fake.host.paths.socket });
    expect(await api.health({})).toEqual({ ok: true, checkedAt: null });
  } finally {
    await server.close();
  }
});
