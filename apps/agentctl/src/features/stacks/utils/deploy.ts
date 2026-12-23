// Networks and stack deploys (plain Compose or Coolify): where a stack lives, what a deploy is told by and why one
// happens. Running them is deploy.service.ts.
import { join } from 'node:path';
import { sha256Hex } from '@agentlab/platform/utils/hash';
import type { AgentCfg, Cluster } from '@/core/config.ts';
import type { StackKind } from './coolify.ts';
import * as render from './render.ts';

export const LABEL = 'io.agentlab.cluster';

// One row of `docker ps` for a stack; state and status are Docker's own words.
export interface ContainerRow {
  name: string;
  state: string;
  status: string;
  service: string;
  rendered: string;
}

export function rendered(cfg: Cluster, ...parts: string[]): string {
  return join(cfg.data, 'rendered', ...parts);
}

export function stackFolder(cfg: Cluster, stack: string): string {
  return rendered(cfg, 'compose', stack);
}

export function composeFile(cfg: Cluster, stack: string): string {
  return join(stackFolder(cfg, stack), 'docker-compose.yml');
}

export function marker(cfg: Cluster, stack: string): string {
  return join(stackFolder(cfg, stack), '.deployed');
}

// Whether the text differs from the digest a deploy left (`seen`: its file's content, undefined when there is none).
export function changedFrom(seen: string | undefined, text: string): boolean {
  return seen === undefined || seen.trim() !== sha256Hex(text);
}

// [network, bridge interface, subnet]: the edge's, the hub's address over WARP, Docket's, the published hub port's and one
// per agent.
export function networks(cfg: Cluster): [string, string, string][] {
  return [
    [render.EDGE_NETWORK, render.EDGE_BRIDGE, render.EDGE_SUBNET],
    ...(render.warpRoute(cfg)
      ? [[render.HUB_WARP_NETWORK, render.HUB_WARP_BRIDGE, render.HUB_WARP_SUBNET] as [string, string, string]]
      : []),
    [render.DOCKET_NETWORK, render.DOCKET_BRIDGE, render.DOCKET_SUBNET],
    ...(cfg.hub.publish
      ? [
          [render.HUB_PUBLISHED_NETWORK, render.HUB_PUBLISHED_BRIDGE, render.HUB_PUBLISHED_SUBNET] as [
            string,
            string,
            string,
          ],
        ]
      : []),
    ...cfg.agents.map((a): [string, string, string] => [render.network(a.id), render.bridge(a.id), a.subnet]),
  ];
}

// A container as one look at the host shows it.
export interface Seen {
  id: string;
  project: string;
  running: boolean;
  ref: string; // the image as the container names it
  image: string; // the id of the image it runs
}

// Every container and image tag, looked at once: asking Docker about each stack and each of its containers took about a
// second a stack, and a pass over the stacks asks about every one.
export interface Look {
  containers: Seen[];
  tags: Map<string, string>; // tag -> image id
}

// What `deploy.observing` has going: one look at the host, taken when first asked and again after any deploy (which
// changes what runs). Shared by everything that deploys in this process.
export const observation: { looking: { look: Look | null } | null } = { looking: null };

// `docker ps` rows (name, state, status, service, rendered digest, tab separated) of a stack's containers.
export function parseRows(text: string): ContainerRow[] {
  const out: ContainerRow[] = [];
  for (const line of text.split('\n')) {
    const parts = line.split('\t');
    if (parts.length !== 5) continue;
    const [name = '', state = '', status = '', service = '', digestText = ''] = parts;
    out.push({ name, state, status, service, rendered: digestText });
  }
  return out;
}

// The look at the host out of `docker inspect` of every container (one per line) and `docker image ls` (tag, id).
export function parseLook(inspected: string, listing: string): Look {
  const containers: Seen[] = [];
  for (const line of inspected.split('\n').filter(Boolean)) {
    const [id = '', project = '', running = '', ref = '', image = ''] = line.split('\t');
    containers.push({ id, project, running: running === 'true', ref, image });
  }
  const tags = new Map<string, string>();
  for (const line of listing.split('\n').filter(Boolean)) {
    const [tag = '', id = ''] = line.split('\t');
    tags.set(tag, id);
  }
  return { containers, tags };
}

export function withTag(ref: string): string | null {
  if (ref.includes('@')) return null;
  return ref.slice(ref.lastIndexOf('/') + 1).includes(':') ? ref : `${ref}:latest`;
}

// Why an agent gave no answer about its T3 chats.
export const T3 = {
  STOPPED: 'its container is not running',
  UNREADABLE: 'its Accounts app did not answer',
} as const;
export const ASK_T3_S = 60;

export function agentOf(cfg: Cluster, stack: string): AgentCfg | undefined {
  return cfg.agents.find((a) => stack === `agentlab-agent-${a.id}`);
}

// Whether a stack deploys, and why:
//   asked    forced (--force, or the stack named)      changed  its rendered file differs from the deployed one
//   stopped  it has no containers at all               newer    a newer image than its containers run (detail: tags)
//   current  nothing to do                             busy     a newer image, but its agent is mid-turn (detail: id)
export type DeployKind = 'asked' | 'changed' | 'stopped' | 'newer' | 'current' | 'busy';
const DEPLOYS: ReadonlySet<DeployKind> = new Set(['asked', 'changed', 'stopped', 'newer']);

export class Reason {
  readonly kind: DeployKind;
  readonly detail: string;

  constructor(kind: DeployKind, detail = '') {
    this.kind = kind;
    this.detail = detail;
  }

  deploys(): boolean {
    return DEPLOYS.has(this.kind);
  }

  // What a deploy line adds: only a newer image says why.
  note(): string {
    return this.kind === 'newer' ? ` (newer image: ${this.detail})` : '';
  }

  // Why a stack with a newer image waits, or ''.
  skip(): string {
    if (this.kind !== 'busy') return '';
    return `${this.detail} busy (a T3 turn is running); its new image goes live on the next apply`;
  }
}

// Stacks deployed this run: a second Coolify deploy while the first still runs would race it.
export const DEPLOYED = new Set<string>();
export const SETTLE_S = 15 * 60;
export const STUCK_S = 3 * 60; // no container of the new render while an old one still stands: Coolify couldn't replace it
export const PULL_S = 10 * 60;
export const LEFTOVER = /^[0-9a-f]{12}_/;
export const GONE = 'is no longer on this host'; // how imageLag ends for a container whose image tag was removed
export const SETTLE_TRIES = 10;
export const SETTLE_WAIT_S = 3; // a stack Coolify is still recreating: its old containers go as they're listed

export function deployedThisRun(stack: string): boolean {
  return DEPLOYED.has(stack);
}

export function isUp(row: ContainerRow, kind: StackKind): boolean {
  return row.state === 'running' || (kind === 'companion' && row.status.startsWith('Exited (0)'));
}

// Service names of a rendered compose file (two-space keys under `services:`).
export function composeServices(text: string): Set<string> {
  return new Set(composeImages(text).keys());
}

// Each service of a rendered compose file with the image it runs ('' when it names none).
export function composeImages(text: string): Map<string, string> {
  const at = text.indexOf('\nservices:\n');
  const body = at < 0 ? '' : text.slice(at + '\nservices:\n'.length);
  const found = new Map<string, string>();
  let service = '';
  for (const line of body.split('\n')) {
    if (line && !line.startsWith(' ')) break;
    const name = /^ {2}([\w.-]+):\s*$/.exec(line)?.[1];
    if (name) found.set((service = name), '');
    const image = /^ {4}image:\s*"?([^"\s]+)"?\s*$/.exec(line)?.[1];
    if (image && service) found.set(service, image);
  }
  return found;
}

// 'name policy' of `docker inspect -f '{{.Name}} {{.HostConfig.RestartPolicy.Name}}'`, the name without its slash.
export function nameAndPolicy(info: string): [string, string] {
  const text = info.trim().replace(/^\/+/, '');
  const at = text.indexOf(' ');
  return at < 0 ? [text, ''] : [text.slice(0, at), text.slice(at + 1)];
}
