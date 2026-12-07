// The watcher's sensing loops: every 30 s storage, secrets and containers (each fix it finds becomes a job); every 15 s
// the alerts; every second the agents' request folders. They produce jobs and notices; they aren't jobs themselves.
import { readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Request } from '@agentlab/requests';
import type { Queue } from 'bullmq';
import type { Host } from '../context.ts';
import { ALERTS_EVERY_MS, CHECK_EVERY_MS, REQUEST_POLL_MS } from '../settings.ts';
import * as alerts from './alerts.ts';
import { intake } from './agent-requests.ts';
import { exposeIntake } from './expose.ts';
import { networkFixes, snapshot } from './inventory.ts';
import * as secrets from './secrets.ts';
import * as storage from './storage.ts';

type State = storage.StorageState & secrets.SecretsState;

const LOG_KEPT_S = 7 * 86400; // a finished job's log, once its job is gone from the queue

// One failing check never stops the others; its failure is on the hub's feed.
export async function guarded(host: Host, name: string, step: () => Promise<void>): Promise<void> {
  try {
    await step();
  } catch (error) {
    host.store.event('watcher', `${name} check failed`, `${(error as Error).name}: ${(error as Error).message}`, false);
  }
}

// Job logs whose job the queue no longer has, a week after they were last written.
export async function pruneLogs(host: Host, queues: readonly Queue[]): Promise<void> {
  const dir = join(host.paths.watch, 'jobs');
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith('.log')) continue;
    const id = name.slice(0, -4);
    const path = join(dir, name);
    if (Date.now() / 1000 - statSync(path).mtimeMs / 1000 < LOG_KEPT_S) continue;
    const kept = await Promise.all(queues.map((q) => q.getJob(id)));
    if (!kept.some(Boolean)) rmSync(path, { force: true });
  }
}

export async function checkOnce(host: Host, queues: readonly Queue[]): Promise<void> {
  const loaded = host.store.load('state.json');
  const state = (typeof loaded === 'object' && loaded !== null ? loaded : {}) as State;
  await guarded(host, 'storage', () => storage.check(host, state));
  await guarded(host, 'secrets', () => secrets.check(host, state));
  await guarded(host, 'containers', async () => {
    const { items } = await snapshot(host);
    for (const fix of await networkFixes(host, items)) await host.enqueue.joinNetworks(fix);
  });
  host.store.dump('state.json', state);
  host.store.trimEvents();
  await guarded(host, 'job logs', () => pruneLogs(host, queues));
}

export function every(ms: number, step: () => Promise<void>, stop: AbortSignal): Promise<void> {
  return (async () => {
    while (!stop.aborted) {
      await step();
      await Bun.sleep(ms);
    }
  })();
}

// Runs until `stop`: checks in the background (docker is slow), requests every second.
export async function watch(
  host: Host,
  queues: readonly Queue[],
  queueRequest: (agent: string, request: Request, legacy?: string) => Promise<unknown>,
  onCheck: () => Promise<void>,
  stop: AbortSignal,
): Promise<void> {
  await Promise.all([
    every(
      CHECK_EVERY_MS,
      async () => {
        await checkOnce(host, queues);
        await guarded(host, 'schedules', onCheck);
      },
      stop,
    ),
    every(REQUEST_POLL_MS, () => guarded(host, 'agent requests', () => intake(host, queueRequest)), stop),
    every(
      REQUEST_POLL_MS,
      () =>
        guarded(host, 'public routes', async () => {
          await Promise.resolve();
          exposeIntake(host);
        }),
      stop,
    ),
    // its own pace: under memory pressure the container checks above slow down, and this must not
    every(
      ALERTS_EVERY_MS,
      () =>
        guarded(host, 'alerts', async () => {
          await alerts.check(host);
        }),
      stop,
    ),
  ]);
}
