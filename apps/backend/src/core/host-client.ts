// The host API (contracts' `host`, a unix socket only the hub's group opens): what the watcher sees (containers, usage,
// events), and the host's work the admin starts (restarts, logs, Manage jobs, conversions, cleanups). Screens read a
// snapshot kept for a moment, so one page (or one look for changes) asks the host once. `HostClient` is the service;
// `Host` is its promise form, which the hub's screens hold.
import { client, CallError, type Client, type ClientOptions } from '@agentlab/core';
import {
  host,
  type Containers,
  type DepsRun,
  type Event,
  type HeldUpdate,
  type Manage,
  type Usage,
} from '@agentlab/core/host';
import { jobs, type JobView } from '@agentlab/core/jobs';
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import { Context, Effect, Layer } from 'effect';
import { Refusal } from './answer.ts';
import type { RunApi } from './runner.ts';

export const SNAPSHOT_MS = 1500;
export const NO_WATCHER = 'This machine’s watcher (agentlab-watch) is not running, so nothing can change right now.';
export const NO_HOST = 'This machine is not answering right now.';

type HostCalls = typeof host & typeof jobs;

export interface Snapshot {
  up: boolean; // the host answered
  usage: Usage | null;
  containers: Containers;
  events: Event[];
  jobs: JobView[];
  held: HeldUpdate[]; // updates held back (dependency checks failed, or rolled back after breaking a service)
  depsRun: DepsRun | null; // the dependency job's last run: what it took, and the test failures that were not its
}

const EMPTY_CONTAINERS: Containers = { at: 0, items: [], stacks: [] };
export const ALIVE_WITHIN_MS = 2 * MINUTE_MS;

export function watcherAlive(s: Snapshot): boolean {
  return s.usage !== null && Date.now() - s.usage.at < ALIVE_WITHIN_MS;
}

export interface HostClientApi {
  readonly api: Client<HostCalls>;
  // what the watcher saw, asked once per SNAPSHOT_MS however many screens want it
  snapshot: Effect.Effect<Snapshot>;
  forget: Effect.Effect<void>;
  // the watcher's last look is recent: what the hub asks of the host can happen now
  alive: Effect.Effect<boolean>;
  // a change that needs the watcher refuses, in words for the person, while it is not running
  needWatcher: Effect.Effect<void, Refusal>;
  // a Manage job for the host queue, checked here and again there; its job
  manage(by: string, job: Manage): Effect.Effect<string, Refusal>;
  restart(container: string): Effect.Effect<string, Refusal>;
  // a call whose refusal is the person's to read (a 4xx carries the host's why); a host that doesn't answer says so
  call<T>(make: () => Promise<T>): Effect.Effect<T, Refusal>;
}

export class HostClient extends Context.Service<HostClient, HostClientApi>()('agentlab/HostClient') {
  static make(opts: ClientOptions): HostClientApi {
    const api = client({ ...host, ...jobs }, { timeoutMs: 15_000, ...opts });
    let kept: [number, Promise<Snapshot>] | undefined;

    const read = async (): Promise<Snapshot> => {
      const [containers, usage, events, list, held] = await Promise.allSettled([
        api.containers({}),
        api.usage({}),
        api.events({ limit: 1000 }),
        api.list({}),
        api.held({}),
      ]);
      return {
        up: containers.status === 'fulfilled',
        containers: containers.status === 'fulfilled' ? containers.value : EMPTY_CONTAINERS,
        usage: usage.status === 'fulfilled' ? usage.value : null,
        events: events.status === 'fulfilled' ? events.value.events : [],
        jobs: list.status === 'fulfilled' ? list.value.jobs : [],
        held: held.status === 'fulfilled' ? held.value.held : [],
        depsRun: held.status === 'fulfilled' ? (held.value.run ?? null) : null,
      };
    };
    const forget = Effect.sync(() => {
      kept = undefined;
    });
    const snapshot = Effect.suspend(() => {
      const at = performance.now();
      const shared = kept && at - kept[0] < SNAPSHOT_MS ? kept[1] : undefined;
      if (shared) return Effect.promise(() => shared);
      const fresh = read();
      kept = [at, fresh];
      return Effect.promise(() => fresh);
    });
    const alive = Effect.map(snapshot, watcherAlive);
    const call = <T>(make: () => Promise<T>): Effect.Effect<T, Refusal> =>
      Effect.tryPromise({
        try: make,
        catch: (error) =>
          error instanceof CallError && error.status >= 400 && error.status < 500
            ? new Refusal(error.message, { cause: error })
            : new Refusal(NO_HOST, { cause: error }),
      }).pipe(Effect.tap(() => forget));

    return {
      api,
      snapshot,
      forget,
      alive,
      needWatcher: Effect.flatMap(alive, (up) => (up ? Effect.void : Effect.fail(new Refusal(NO_WATCHER)))),
      manage: (by, job) =>
        Effect.map(
          call(() => api.manage({ by, job })),
          (made) => made.id,
        ),
      restart: (container) =>
        Effect.flatMap(
          call(() => api.restart({ container })),
          (out) => (out.ok ? Effect.succeed(out.message) : Effect.fail(new Refusal(out.message))),
        ),
      call,
    };
  }

  static layer(opts: ClientOptions): Layer.Layer<HostClient> {
    return Layer.sync(HostClient, () => HostClient.make(opts));
  }
}

export class Host {
  readonly api: Client<HostCalls>;
  private readonly service: HostClientApi;

  private readonly runner: RunApi;

  constructor(opts: ClientOptions, runner: RunApi) {
    this.service = HostClient.make(opts);
    this.api = this.service.api;
    this.runner = runner;
  }

  snapshot(): Promise<Snapshot> {
    return this.runner.promise(this.service.snapshot);
  }

  forget(): void {
    this.runner.sync(this.service.forget);
  }

  alive(): Promise<boolean> {
    return this.runner.promise(this.service.alive);
  }

  needWatcher(): Promise<void> {
    return this.runner.promise(this.service.needWatcher);
  }

  manage(by: string, job: Manage): Promise<string> {
    return this.runner.promise(this.service.manage(by, job));
  }

  restart(container: string): Promise<string> {
    return this.runner.promise(this.service.restart(container));
  }

  call<T>(make: () => Promise<T>): Promise<T> {
    return this.runner.promise(this.service.call(make));
  }
}
