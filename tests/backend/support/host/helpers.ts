// A host on a temporary data folder, with a command runner that records what it was asked and answers from a script.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Container } from '@agentlab/core/host';
import type { ClusterJson } from '@agentlab/platform/cluster';
import { exampleCluster } from '@agentlab/platform/cluster/testing';
import { logger } from '@agentlab/platform/log';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import type { Job } from 'bullmq';
import { Effect } from 'effect';
import type { CleanupScratch } from '#backend/src/features/cleanup/scratch.service.ts';
import { EventsLayer, eventSink, EventsService } from '#backend/src/features/events/index.ts';
import { handlers as workerHandlers, type WorkerEnv } from '#backend/src/features/jobs/utils/worker.ts';
import type { Enqueue, EventSink, Host, JobRef } from '#backend/src/core/host-context.ts';
import { pathsOf } from '#backend/src/core/utils/host-settings.ts';
import type { Ran, Runner, RunOptions } from '#backend/src/core/run.ts';
import { Runner as EffectRunner, type RunApi } from '#backend/src/core/runner.ts';
import { watchStore } from '#backend/src/core/watch-folder.ts';

export const FIXTURES = join(import.meta.dir, 'fixtures');
export const me = process.getuid?.() ?? 0;

// What the entry gives the code that takes a Promise: the plain runs of Effect.
export const testRun: RunApi = EffectRunner.make(Effect);

// The host queue's handlers over a host, on the plain runs of Effect.
export const handlers = (host: Host, env: WorkerEnv = {}) => workerHandlers(host, env, testRun);

// The activity log in `dir` as the host's plain calls.
export function eventSinkAt(dir: string): EventSink {
  const service = Effect.runSync(Effect.service(EventsService).pipe(Effect.provide(EventsLayer(dir))));
  return eventSink(service, testRun);
}

export interface Call {
  cmd: string[];
  opts: RunOptions;
}

export interface Fake {
  host: Host;
  calls: Call[];
  enqueued: { kind: string; data: unknown }[];
  cfg: ClusterJson;
  answer: (cmd: string[], opts: RunOptions) => Ran | Promise<Ran>;
}

// Two people's agents (sara, omar) with folders under the temp data, companions helper (sara's) and boss-bot (omar's).
export function clusterIn(data: string, extra: Partial<ClusterJson> = {}): ClusterJson {
  const base = exampleCluster();
  const [first, , third] = base.agents;
  if (!first || !third) throw new Error('example cluster changed');
  return {
    ...base,
    data,
    agents: [
      { ...first, id: 'sara', owner: 'sara@example.com', path: join(data, 'agents', 'sara'), storage_unit: '' },
      { ...third, id: 'omar', owner: 'omar@example.com', path: join(data, 'agents', 'omar'), storage_unit: '' },
    ],
    companions: [
      { name: 'helper', display_name: 'Helper', agent: 'sara' },
      { name: 'boss-bot', display_name: 'Boss', agent: 'omar' },
    ],
    ...extra,
  };
}

export function fakeHost(opts: { data?: string; cluster?: Partial<ClusterJson> } = {}): Fake {
  const data = opts.data ?? mkdtempSync(join(tmpdir(), 'host-'));
  const fake: Fake = {
    calls: [],
    enqueued: [],
    cfg: clusterIn(data, opts.cluster),
    answer: () => ({ code: 0, out: '' }),
    host: undefined as unknown as Host,
  };
  for (const a of fake.cfg.agents) mkdirSync(join(a.path, 'home'), { recursive: true });
  const run: Runner = async (cmd, o = {}) => {
    fake.calls.push({ cmd: [...cmd], opts: o });
    return fake.answer([...cmd], o);
  };
  let n = 0;
  const queued =
    (kind: string) =>
    async (data: unknown): Promise<JobRef> => {
      await Promise.resolve();
      fake.enqueued.push({ kind, data });
      n += 1;
      return { queue: 'test', id: `${kind}-${n}` };
    };
  const enqueue: Enqueue = {
    manage: (job, by) => queued('manage')({ job, by }),
    convert: (disk, by) => queued('convert')({ disk, by }),
    janitor: (why) => queued('janitor')({ why }),
    t3Frontend: (why) => queued('t3-frontend')({ why }),
    joinNetworks: (fix) => queued('join-networks')(fix),
  };
  const paths = pathsOf(data);
  const map = join(paths.data, 'secrets-map.json');
  writeFileSync(map, readFixture('secrets-map.json'));
  fake.host = {
    paths,
    store: watchStore(paths.watch),
    events: eventSinkAt(paths.watch),
    cluster: () => fake.cfg,
    run,
    log: logger('host-test', () => undefined),
    agentctl: '/repo/cli/agentctl',
    secretsMap: map,
    enqueue,
  };
  return fake;
}

// One row of containers.json as the inventory writes it: what a test names, the rest empty.
export function container(row: Partial<Container> & { name: string }): Container {
  return { service: '', stack: '', state: null, status: null, image: null, created: null, ...row };
}

export function readFixture(name: string): string {
  return readFileSync(join(FIXTURES, name), 'utf8');
}

// A stand-in for a BullMQ job where only its data, id and tries matter.
export function fakeJob(id: string, data: Record<string, unknown> = {}, attemptsMade = 0, attempts = 3): Job {
  const job = {
    id,
    data,
    attemptsMade,
    opts: { attempts },
    progress: [] as unknown[], // every updateProgress, in order
    updateData: async (next: Record<string, unknown>) => {
      await Promise.resolve();
      job.data = next;
    },
    updateProgress: async (p: unknown) => {
      await Promise.resolve();
      job.progress.push(p);
    },
  };
  return job as unknown as Job;
}

// What a promise was rejected with (a test fails if it resolved).
export async function rejection(promise: Promise<unknown> | undefined): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected a rejection');
}

// The cleanup's session scratch with nothing in it, for tests of the other parts.
export const NO_SCRATCH: CleanupScratch = {
  sweep: () => Effect.succeed([]),
  host: () => Effect.succeed([]),
  agent: () => Effect.succeed([]),
};

export function write(path: string, text: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

// What curl prints for an agent's Accounts app answering `body` with `status` (the body, then the status line).
export function accountsAnswer(body: unknown, status = 200): { code: number; out: string } {
  return { code: 0, out: `${JSON.stringify(body)}\n${status}` };
}

// Its answer to contracts' `runtime.worktrees`: when each worktree's last chat finished (epoch ms; null while one is
// live). The agent's wire holds epoch seconds.
export function worktreesAnswer(done: Record<string, number | null>): { code: number; out: string } {
  const use = (at: number | null) => ({
    done: at === null ? null : at / SECOND_MS,
    running: at === null,
    open: 1,
    last: (at ?? 0) / SECOND_MS,
  });
  return accountsAnswer({
    known: true,
    trees: Object.fromEntries(Object.entries(done).map(([wt, at]) => [wt, use(at)])),
  });
}
