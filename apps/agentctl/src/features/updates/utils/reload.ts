// A code deploy without recreating a container: the releases folder is mounted into each service (compose.ts), so after
// the launcher has switched `current`, a restart of the service's process is all its new code needs. Each unit (a
// service of ours) has a key, a hash of the files it runs in the release; code.json records the key each unit last
// started with, and the reload restarts exactly the units whose key moved, side by side, each behind a health gate of its
// own. A unit whose container this run recreated already started on the current release and is only recorded.
// This file holds what needs no machine: the units, the record's shape and what a container's state says.
import { t3FrontendAccess } from '@agentlab/platform/cluster';
import { join } from 'node:path';
import type { Cluster } from '@/core/config.ts';
import { isObject, type Json } from '@/core/util.ts';
import { channels, release, render } from '@/features/stacks/index.ts';
import { READY_S, STEADY_S, WORKSPACE_FILES, type Job, type Part, type Runs, type Stuck } from './codekey.ts';

export { READY_S, STEADY_S, WORKSPACE_FILES, type Job, type Part, type Stuck };

export interface Unit extends Runs {
  id: string; // what code.json calls it: hub, gate, docket, channels-<person>
  stack: string;
  service: string;
}

// The services of ours that run from the release. Docket and the hub are always there, a channels service per person.
export function units(cfg: Cluster): Unit[] {
  return [
    { id: 'gate', stack: 'agentlab-core', service: 'gate', entry: release.entry('gate'), reads: [] },
    {
      id: 'hub',
      stack: 'agentlab-core',
      service: 'hub',
      entry: release.entry('hub'),
      reads: [release.migrations('hub'), release.STATIC], // the web app's bundle is served from the release
    },
    {
      id: 'docket',
      stack: render.DOCKET_STACK,
      service: 'docket',
      entry: release.entry('docket'),
      reads: [release.migrations('docket')],
    },
    ...(t3FrontendAccess(cfg).route !== 'off'
      ? [
          {
            id: 't3-frontend',
            stack: 'agentlab-core',
            service: 't3-frontend',
            entry: release.entry('t3-frontend'),
            reads: [],
          },
        ]
      : []),
    ...channels.people(cfg).map((who) => ({
      id: `channels-${who}`,
      stack: channels.stackName(who),
      service: 'channels',
      entry: release.entry('channels'),
      reads: [release.migrations('channels')],
    })),
  ];
}

// The host's own programs, systemd units that run from `current` (the queue runs the host's Valkey, not our code): the
// watcher and the throttle both run the host entry, so one key stands for both, recorded in code.json as `host`.
export const HOST_UNITS = ['agentlab-watch.service', 'agentlab-throttle.service'];
export const HOST: Runs = { id: 'host', entry: release.entry('host'), reads: [] };

export interface Started {
  key: string;
  release: string; // the release folder it started from
}

export const recordPath = (cfg: Cluster): string => join(cfg.data, 'state', 'code.json');

// What code.json says each unit started with; entries of another shape are left out.
export function recordedFrom(loaded: Json): Record<string, Started> {
  const out: Record<string, Started> = {};
  for (const [id, v] of Object.entries(loaded)) {
    if (isObject(v) && typeof v['key'] === 'string' && typeof v['release'] === 'string') {
      out[id] = { key: v['key'], release: v['release'] };
    }
  }
  return out;
}

// The releases some unit loaded its code from, one name a line: the launcher never removes them (cli/agentctl), since
// a process that kept running holds its release's files.
export function inUseText(current: string, recorded: Record<string, Started>): string {
  const names = new Set([current, ...Object.values(recorded).map((s) => s.release)]);
  return `${[...names].sort().join('\n')}\n`;
}

export type Action = 'restart' | 'record' | 'current' | 'down' | 'stale';

export interface Need {
  job: Job;
  action: Action;
  parts: Part[];
}

export interface State {
  Running?: boolean;
  Restarting?: boolean;
  StartedAt?: string;
  Health?: { Status?: string };
}

// A container's state as `docker inspect -f '{{json .State}}'` printed it; null when it can't be read.
export function parseState(rc: number, out: string): State | null {
  if (rc) return null;
  try {
    return JSON.parse(out) as State;
  } catch {
    return null;
  }
}

// The line for a job restarted in place: an agent's parts are its programs (agent-<id>/<program>), and it says which moved.
export function restartedLine(job: string, parts: Part[], release: string, seconds: number): string {
  const programs = parts.filter((p) => p.id !== job).map((p) => p.id.slice(job.length + 1));
  return `  ${job} restarted on release ${release} (${[...programs, `${seconds.toFixed(1)}s`].join(', ')})`;
}

// Whether a container is up, healthy and not restarting itself.
export function healthy(s: State | null | undefined): boolean {
  return Boolean(s?.Running && !s.Restarting && s.Health?.Status === 'healthy');
}

// What a container that is not healthy is doing.
export function whyNot(first: State | null | undefined): string {
  if (!first) return 'no container';
  if (first.Restarting) return 'restarting';
  if (first.Running) return first.Health?.Status ?? 'running';
  return 'stopped';
}

export interface Reloaded {
  host: string[]; // the host units restarted (the watcher, the throttle)
  restarted: string[]; // the units restarted, healthy
  recorded: string[]; // the units that started on this release already
  containers: string[]; // the containers of those restarted, which have shown they stay up
  stuck: Stuck[]; // the agents whose programs would not stop: left as they are, not recorded, for a person to restart
}

// A reload while its jobs restart side by side: how far they are, what failed, and what code.json will say.
export interface Running {
  done: number;
  total: number;
  names: string; // the jobs, for the progress line
  failures: string[];
  now: Record<string, Started>;
  out: Reloaded;
}
