// What every part of the host works with: the cluster as it is now, its folders, a command runner, the activity log
// and the host queue. The entry provides it once for every feature's layer.
import type { ClusterJson } from '@agentlab/platform/cluster';
import type { Event, Manage } from '@agentlab/core/host';
import type { Logger } from '@agentlab/platform/log';
import { Context, Layer } from 'effect';
import type { Runner } from './run.ts';
import type { Paths } from './utils/host-settings.ts';
import type { WatchStore } from './watch-folder.ts';

// The activity log as the parts of the host use it; the events feature is its one writer.
export interface EventSink {
  record: (kind: string, title: string, detail?: string, ok?: boolean) => void;
  list: (kinds?: readonly string[], limit?: number) => Event[]; // newest first
  trim: () => void;
}

export interface JobRef {
  queue: string;
  id: string;
}

// Work handed to the host queue from the checks and the API (jobs/utils/enqueue.ts).
export interface Enqueue {
  manage: (job: Manage, by: string) => Promise<JobRef>;
  convert: (disk: string, by: string) => Promise<JobRef>;
  janitor: (why: string) => Promise<JobRef>;
  t3Frontend: (why: string) => Promise<JobRef>;
  joinNetworks: (fix: NetworkFixData) => Promise<JobRef>;
}

export interface NetworkFixData {
  container: string;
  service: string;
  connect: string[];
  disconnect: string[];
  agent: string;
}

// A short notice that asks agents to act, in their T3: agent ids, or the host agent's. `title` names the chat it starts
// when an agent has no open chat.
export interface Tell {
  agents: string[];
  title: string;
  text: string;
}

export interface Host {
  readonly paths: Paths;
  readonly store: WatchStore;
  readonly events: EventSink;
  readonly cluster: () => ClusterJson; // re-read when cluster.json changes; a broken file keeps the last good one
  readonly run: Runner;
  readonly log: Logger;
  readonly agentctl: string; // the launcher, cli/agentctl
  readonly secretsMap: string; // secrets-map.json
  readonly enqueue: Enqueue;
}

// The host as an Effect service, provided once at main for every feature's layer.
export class HostContext extends Context.Service<HostContext, Host>()('agentlab/host/HostContext') {
  static layer(host: Host): Layer.Layer<HostContext> {
    return Layer.succeed(HostContext, host);
  }
}

// The cluster's agents that have a folder, as the checks use them.
export function agentsOf(host: Host): ClusterJson['agents'] {
  return host.cluster().agents.filter((a) => a.id && a.path);
}
