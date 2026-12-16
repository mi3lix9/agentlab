// The first start of the TypeScript host, on files the Python watcher, hub and agents left (fixtures/python, in their
// exact formats): every queued, running and requested thing becomes a job or an answer, once, with backups.
import { beforeEach, expect, test } from 'bun:test';
import {
  cpSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { subjectOf, type Request } from '@agentlab/platform/requests';
import type { Queue } from 'bullmq';
import { Effect } from 'effect';
import { HostContext, type Host } from '#backend/src/core/host-context.ts';
import { requestOf } from '#backend/src/features/companions/utils/requests.ts';
import { JobsMigrateService, type Migrator } from '#backend/src/features/jobs/index.ts';
import { manageOf } from '#backend/src/features/jobs/utils/migrate.ts';
import { fakeHost, FIXTURES, type Fake } from '#tests/backend/support/host/helpers.ts';

const PY = join(FIXTURES, 'python');
const migrate = (host: Host, m: Migrator) =>
  Effect.runPromise(
    Effect.flatMap(Effect.service(JobsMigrateService), (service) => service.migrate(m)).pipe(
      Effect.provide(JobsMigrateService.layer),
      Effect.provide(HostContext.layer(host)),
    ),
  );

interface Added {
  name: string;
  data: Record<string, unknown>;
  opts: { jobId?: string; attempts?: number };
}

// A host queue that keeps what is added, by job id, as BullMQ does.
function fakeQueue(): { queue: Queue; added: Map<string, Added> } {
  const added = new Map<string, Added>();
  const queue = {
    name: 'host',
    getJob: (id: string) => Promise.resolve(added.get(id)),
    add: (name: string, data: Record<string, unknown>, opts: Added['opts']) => {
      added.set(opts.jobId ?? String(added.size), { name, data, opts });
      return Promise.resolve({ id: opts.jobId });
    },
  };
  return { queue: queue as unknown as Queue, added };
}

let fake: Fake;
let hostQueue: ReturnType<typeof fakeQueue>;
let requests: { agent: string; request: Request; legacy: string }[];

const sara = (): string => join(fake.cfg.agents[0]?.path ?? '', 'home');

beforeEach(() => {
  fake = fakeHost();
  hostQueue = fakeQueue();
  requests = [];
  cpSync(join(PY, 'watch'), fake.host.paths.watch, { recursive: true });
  cpSync(join(PY, 'agent-requests'), join(sara(), '.agentlab', 'requests'), { recursive: true });
});

const run = () =>
  migrate(fake.host, {
    hostQueue: hostQueue.queue,
    request: async (agent, request, legacy) => {
      await Promise.resolve();
      requests.push({ agent, request, legacy });
      return { queue: 'host-requests', id: `request-${agent}-${request.id}` };
    },
  });

const result = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(sara(), '.agentlab', 'results', `${name}.json`), 'utf8')) as Record<string, unknown>;

test('runs every step once; a second start changes nothing', async () => {
  expect(await run()).toEqual(['running-jobs', 'manage-queue', 'hub-requests', 'agent-requests']);
  const jobs = hostQueue.added.size;
  const calls = fake.calls.length;
  expect(await run()).toEqual([]);
  expect(hostQueue.added.size).toBe(jobs);
  expect(fake.calls.length).toBe(calls);
  const record = JSON.parse(readFileSync(join(fake.host.paths.watch, '.migrations.json'), 'utf8')) as object;
  expect(Object.keys(record)).toEqual(['running-jobs', 'manage-queue', 'hub-requests', 'agent-requests']);
});

test('the job still running is first in the host queue, so nothing queued behind it runs agentctl beside it', async () => {
  await run();
  expect([...hostQueue.added.keys()][0]).toBe('manage-1764710000-0a1b2c3d');
});

test('a queued conversion of a disk name that could be read as an option fails as a job, never reaching agentctl', async () => {
  const queue = join(fake.host.paths.watch, 'jobs', 'queue');
  const bad = { id: '1764720050-0f0f0f0f', op: 'storage.convert', args: { disk: '--all' }, by: 'a', queued: 1 };
  writeFileSync(join(queue, '1764720050-0f0f0f0f.json'), JSON.stringify(bad));
  await run();
  expect(fake.enqueued.filter((e) => e.kind === 'convert')).toHaveLength(1); // the fixture's good one only
  expect(hostQueue.added.get('manage-1764720050-0f0f0f0f')?.data['job']).toEqual({
    op: 'storage.convert',
    disk: '--all',
  });
});

test("the admin's queued jobs become manage jobs; a half-written file is left alone; each is backed up first", async () => {
  await run();
  expect(hostQueue.added.get('manage-1764720000-ab12cd34')).toMatchObject({
    name: 'manage',
    data: {
      job: { op: 'agent.add', id: 'lina', email: 'lina@example.com', memory: '8g', cpus: '2' },
      by: 'admin@example.com',
    },
  });
  expect(hostQueue.added.get('manage-1764720010-00ff00ff')?.data['job']).toEqual({
    op: 'storage.set',
    hostReserve: '15%',
  });
  // a job that doesn't fit the contract still shows: its worker fails it with why
  expect(hostQueue.added.get('manage-1764720020-0badc0de')?.data['job']).toEqual({
    op: 'agent.set',
    id: 'omar',
    memory: '--force',
  });
  expect(fake.enqueued).toContainEqual({
    kind: 'convert',
    data: { disk: 'sara-example-com', by: 'admin@example.com' },
  });
  const queue = join(fake.host.paths.watch, 'jobs', 'queue');
  expect(readdirSync(queue)).toEqual(['1764720040-deadbeef.json.tmp']);
  const backup = join(fake.host.paths.watch, '.pre-ts', 'manage-queue');
  expect(readdirSync(backup).sort()).toEqual([
    '1764720000-ab12cd34.json',
    '1764720010-00ff00ff.json',
    '1764720020-0badc0de.json',
    '1764720030-c0ffee00.json',
  ]);
  expect(readFileSync(join(backup, '1764720000-ab12cd34.json'), 'utf8')).toBe(
    readFileSync(join(PY, 'watch', 'jobs', 'queue', '1764720000-ab12cd34.json'), 'utf8'),
  );
  expect(statSync(backup).mode & 0o777).toBe(0o700);
});

test('a job still running in its unit is followed by a manage job, its log under the new id', async () => {
  await run();
  const job = hostQueue.added.get('manage-1764710000-0a1b2c3d');
  const dir = join(fake.host.paths.watch, 'jobs');
  expect(job?.data).toEqual({
    job: { op: 'agent.remove', id: 'old', deleteData: true },
    by: 'admin@example.com',
    run: {
      unit: 'agentlab-job-1764710000-0a1b2c3d',
      rc: join(dir, '1764710000-0a1b2c3d.rc'),
      log: join(dir, '1764710000-0a1b2c3d.log'),
      from: 0,
      startedMs: 1764710000250,
    },
  });
  const link = join(dir, 'manage-1764710000-0a1b2c3d.log');
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(readlinkSync(link)).toBe(join(dir, '1764710000-0a1b2c3d.log'));
  expect(hostQueue.added.has('manage-1764700000-11112222')).toBe(false); // finished before the update
});

test("the hub's pending buttons are carried out; names the host doesn't know do nothing", async () => {
  fake.answer = (cmd) => ({ code: 0, out: cmd[1] === 'is-active' ? 'inactive' : '' });
  await run();
  expect(fake.calls.some((c) => c.cmd[0] === 'systemd-run' && c.cmd.includes('agentlab-watch-scan'))).toBe(true);
  const manage = fake.enqueued.filter((e) => e.kind === 'manage').map((e) => (e.data as { job: unknown }).job);
  expect(manage).toEqual([{ op: 'stack.deploy', stack: 'agentlab-hub' }]);
  expect(fake.enqueued.filter((e) => e.kind === 'janitor')).toEqual([
    { kind: 'janitor', data: { why: 'from the hub' } },
  ]);
  expect(readdirSync(join(fake.host.paths.watch, 'requests'))).toEqual([]);
  const names = JSON.parse(
    readFileSync(join(fake.host.paths.watch, '.pre-ts', 'hub-requests', 'names.json'), 'utf8'),
  ) as string[];
  expect(names).toHaveLength(7);
});

test("agents' old-form requests are answered in the old form, or become request jobs that will be", async () => {
  await run();
  expect(readdirSync(join(sara(), '.agentlab', 'requests'))).toEqual([]);
  expect(requests.map((r) => [r.request.action, subjectOf(r.request).companion, r.legacy])).toEqual([
    ['create', 'reviewer', 'create~companion~reviewer'],
    ['restart', 'helper', 'restart~companion~helper'],
  ]);
  expect(requests[0]?.request).toMatchObject({ displayName: 'Reviewer' });
  // answered at once, each in <old name>.json
  expect(result('secret~companion~helper')).toMatchObject({ action: 'secret', companion: 'helper', ok: true });
  expect(result('stop~companion~Bad_Name')['ok']).toBe(false);
  expect(result('restart~companion~boss-bot')).toMatchObject({
    ok: false,
    message: 'boss-bot is not one of your companions',
  });
  expect(result('settings~companion~helper')).toMatchObject({
    ok: false,
    message: 'this request needs a JSON object in the file',
  });
  // the secret is in the companion's own folder, 0600, and its value in no backup or answer
  const secret = join(fake.host.paths.secrets, 'companions', 'helper', 'work-tools.md');
  expect(readFileSync(secret, 'utf8')).toBe('xoxb-not-a-real-token\n');
  expect(statSync(secret).mode & 0o777).toBe(0o600);
  const backup = join(fake.host.paths.watch, '.pre-ts', 'agent-requests', 'sara');
  const kept = readFileSync(join(backup, 'secret~companion~helper.json'), 'utf8');
  expect(kept).not.toContain('xoxb');
  expect(statSync(join(backup, 'secret~companion~helper.json')).mode & 0o777).toBe(0o600);
  expect(JSON.stringify(result('secret~companion~helper'))).not.toContain('xoxb');
  expect(
    fake.host.events
      .list()
      .map((e) => e.detail)
      .join('\n'),
  ).not.toContain('xoxb');
});

test('a request job carries the old name, so its answer lands where the old companion command waits', () => {
  const [request] = requestOf('create', 'reviewer', { display_name: 'Reviewer' }, 1);
  expect(request).toMatchObject({ action: 'create', companion: 'reviewer', displayName: 'Reviewer' });
  expect(requestOf('restart', 'helper', { at: 1 }, 1)[0]?.action).toBe('restart');
  expect(requestOf('secret', 'helper', { key: 'a', value: ' ' }, 1)[1]).toBe(
    'the secret value must be a non-empty string',
  );
});

test("the Python job forms map onto the contract's", () => {
  expect(manageOf('agent.remove', { id: 'x1', delete_data: 'yes' })).toEqual({
    op: 'agent.remove',
    id: 'x1',
    deleteData: false,
  });
  expect(manageOf('disk.archive', { disk: 'old' })).toEqual({ op: 'disk.archive', disk: 'old' });
  expect(manageOf('disk.remove', { disk: '../etc' })).toBeUndefined();
  expect(manageOf('shell', {})).toBeUndefined();
});

test('nothing to carry over is fine', async () => {
  const empty = fakeHost();
  const got = await migrate(empty.host, {
    hostQueue: fakeQueue().queue,
    request: () => Promise.reject(new Error('no')),
  });
  expect(got).toHaveLength(4);
  expect(existsSync(join(empty.host.paths.watch, '.pre-ts'))).toBe(false);
});
