// Updates that break a service roll back on their own. A stack whose pinned third-party image changes (versions.json,
// moved by the dependency upgrade) is checked after its deploy: each changed service must come up (healthy, when it
// has a health check) and keep running without a restart. Otherwise the new version is held (pins.holdBack), the
// service's data folder is put back as it was before (the new version may have migrated it), and the stack is deployed
// again on the previous image. The agent image the same way, as a whole: one that doesn't build, or whose agents don't
// come up healthy, is replaced by the one before it, and the build pins that changed are held.
// This file holds what needs no machine: the constants, the shape of a change and what a compose file says.
import type { Cluster } from '@/core/config.ts';
import { channels, deploy, render, type pins } from '@/features/stacks/index.ts';

export const STEADY_S = 30; // a changed service must stay up this long without a restart
export const VERIFY_S = 180; // and come up (healthy, with a health check) within this
export const SNAPSHOT = '.before-update';

export interface Change {
  service: string;
  pin: pins.PinnedImage;
  from: string; // the image it ran
  to: string; // the image the new render names
  data: string | null; // its data folder, kept as it was until the new version proved itself
}

// {service: image} of a rendered compose file (two-space service keys, their four-space `image:`).
export function composeImages(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const at = /(^|\n)services:\n/.exec(text);
  if (!at) return out;
  let service = '';
  for (const line of text.slice(at.index + at[0].length).split('\n')) {
    if (line && !line.startsWith(' ')) break;
    const name = /^ {2}([\w.-]+):\s*$/.exec(line)?.[1];
    if (name) service = name;
    const image = /^ {4}image: "?([^"\s]+)"?\s*$/.exec(line)?.[1];
    if (service && image) out.set(service, image);
  }
  return out;
}

// The folder a pinned service keeps its state in, when it has one worth putting back.
export function dataOf(cfg: Cluster, stack: string, service: string): string | null {
  const agent = deploy.agentOf(cfg, stack);
  if (agent && service === 'files') return render.filesData(cfg, agent); // File Browser's database
  const gowa = cfg.channels.find((c) => stack === channels.stackName(c.owner) && service === `gowa-${c.id}`);
  if (gowa) return channels.sessionOf(cfg, gowa.owner, gowa.id); // GOWA's linked-device store
  if (service === 'bark') return `${cfg.data}/bark`;
  return null;
}

// [service, state, detail, restarts] of a service a check looked at (restarts: how often Docker restarted it).
export type ServiceSeen = [string, string, string, number];

// The states a service in a check may be in.
export const FINE_STATES = ['running', 'healthy', 'starting'];

// What a check says of the services that are not up, or restarted.
export function badSummary(bad: ServiceSeen[]): string {
  return bad.map(([s, st, detail, n]) => `${s} ${st}${detail ? ` (${detail})` : ''}, restarted ${n}x`).join('; ');
}

// The build pins that differ from what the image before was built from: [name, was, now].
export function movedBuilds(
  before: Record<string, string>,
  now: Record<string, string>,
  names: readonly string[],
): [string, string, string][] {
  const out: [string, string, string][] = [];
  for (const name of names) {
    const old = before[name];
    if (!old || old === now[name]) continue;
    out.push([name, old, now[name] ?? '']);
  }
  return out;
}
