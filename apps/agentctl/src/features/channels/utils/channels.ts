// What `agentctl channel` checks and builds before it changes anything: who a channel is for, its name, the
// attachments of a companion, which stacks a change touches.
import { adapter as registered, isChatApp, sharable } from '@agentlab/core/chat-apps';
import type { ChannelAttach, ClusterChannel } from '@agentlab/platform/cluster';
import { ChannelId, collision, triggerProblem } from '@agentlab/core/channels';
import { labelTaken } from '@agentlab/core/channel-rules';
import { ChannelLabel } from '@agentlab/core/host';
import { COMPANION_PORT } from '@agentlab/core/hub-companion';
import { person, type Cluster } from '@/core/config.ts';
import { Failed } from '@/core/util.ts';
import { channels } from '@/features/stacks/index.ts';

export interface AttachOptions {
  name: string;
  default: boolean;
  triggers: string[];
  access: string[];
}

export const DONE = { PAUSE: 'paused', RESUME: 'connecting again', RESTART: 'reconnecting' } as const;

export type Event = keyof typeof DONE;

// The person a channel is for: an agent owner's email, an agent (its owner), or the person's name itself.
export function personFor(cfg: Cluster, owner: string): string {
  const agent = cfg.agents.find((a) => a.id === owner);
  if (agent) return person(agent.owner);
  const who = person(owner);
  if (cfg.agents.some((a) => person(a.owner) === who)) return who;
  throw new Failed(`${owner} is no agent and owns none: a channel belongs to someone with an agent`);
}

export function channelOf(cfg: Cluster, id: string): ClusterChannel {
  const c = cfg.channels.find((x) => x.id === id);
  if (!c) throw new Failed(`no channel ${id} (agentctl channel list)`);
  return c;
}

export function labelOf(label: string): string {
  const parsed = ChannelLabel.safeParse(label);
  if (!parsed.success) throw new Failed(`'${label}': a channel name is 1-40 letters, digits and spaces`);
  return parsed.data;
}

export const stacksOf = (cfg: Cluster, c: ClusterChannel): string[] => [
  channels.stackName(c.owner),
  ...c.attach
    .filter((a) => cfg.companions.some((x) => x.name === a.companion))
    .map((a) => `agentlab-companion-${a.companion}`),
];

// A channel that does not exist yet, once what was asked for is checked.
export function newChannel(cfg: Cluster, id: string, app: string, owner: string, label: string): ClusterChannel {
  if (!ChannelId.safeParse(id).success)
    throw new Failed(`'${id}': a channel id is 2-41 lowercase letters, digits and dashes, starting with a letter`);
  if (cfg.channels.some((c) => c.id === id)) throw new Failed(`the channel ${id} exists already`);
  if (!isChatApp(app)) throw new Failed(`'${app}' is no chat app`);
  const who = personFor(cfg, owner);
  return { id, app, owner: who, label: labelOf(label || registered(app).name), attach: [] };
}

// The companion of the channel's person; a Failed when there is none or it works for someone else.
function companionOf(cfg: Cluster, c: ClusterChannel, companion: string) {
  const comp = cfg.companions.find((x) => x.name === companion);
  if (!comp) throw new Failed(`no companion ${companion}`);
  if (channels.personOf(cfg, comp) !== c.owner) throw new Failed(`${companion} works for someone else than ${c.owner}`);
  return comp;
}

// The channel's attachments with `companion` listening on it, as asked.
export function attached(
  cfg: Cluster,
  c: ClusterChannel,
  id: string,
  companion: string,
  o: AttachOptions,
): ChannelAttach[] {
  const comp = companionOf(cfg, c, companion);
  const bad = triggerProblem(o.triggers);
  if (bad) throw new Failed(bad);
  const mine: ChannelAttach = {
    companion,
    name: (o.name || comp.display_name).slice(0, 60),
    default: o.default,
    triggers: o.triggers,
    access: o.access,
    hooks: `http://companion-${companion}:${COMPANION_PORT}`,
    bare_ids: c.attach.find((a) => a.companion === companion)?.bare_ids ?? false, // changing it would rekey its data
  };
  const list = [...c.attach.filter((a) => a.companion !== companion), mine];
  const why = collision(c.app, list);
  if (why) throw new Failed(`${id}: ${why}`);
  return list;
}

// The channel's attachments without `companion`.
export function detached(c: ClusterChannel, id: string, companion: string): ChannelAttach[] {
  if (!c.attach.some((a) => a.companion === companion)) throw new Failed(`${companion} is not attached to ${id}`);
  return c.attach.filter((a) => a.companion !== companion);
}

// A bot channel's one companion swapped for another of the person's: the new one keeps the channel's default and
// access, answers by its own name, and the service hands it the threads' routing and the directory.
export function moved(
  cfg: Cluster,
  c: ClusterChannel,
  id: string,
  companion: string,
): { was: ChannelAttach; next: ChannelAttach } {
  if (sharable(c.app))
    throw new Failed(`${id} is shared by its companions: attach and detach them (agentctl channel attach|detach)`);
  const was = c.attach[0];
  if (!was) throw new Failed(`no companion is on ${id} yet: attach one (agentctl channel attach)`);
  if (was.companion === companion) throw new Failed(`${companion} is on ${id} already`);
  const comp = companionOf(cfg, c, companion);
  const next: ChannelAttach = {
    companion,
    name: comp.display_name.slice(0, 60),
    default: was.default,
    triggers: [],
    access: was.access,
    hooks: `http://companion-${companion}:${COMPANION_PORT}`,
    bare_ids: false,
  };
  return { was, next };
}

// A channel's new name, when no other channel of its person has it.
export function renamed(cfg: Cluster, c: ClusterChannel, id: string, label: string): string {
  const name = labelOf(label);
  const taken = labelTaken(cfg.channels, c.owner, id, name);
  if (taken) throw new Failed(`${c.owner} has a channel named ${name} already (${taken.id})`);
  return name;
}

export function listLine(c: ClusterChannel): string {
  const who = c.attach.map((a) => `${a.companion}${a.default ? ' (default)' : ''}`).join(', ') || 'no companion';
  return `${c.id}  ${registered(c.app).name}  ${c.owner}  ${c.label}  -> ${who}`;
}
