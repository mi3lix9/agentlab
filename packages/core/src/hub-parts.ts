// The parts the hub's pages share (hub.ts, hub-agents.ts, hub-companions.ts, hub-system.ts). Every time is epoch ms.
import { z } from 'zod';

export const EpochMs = z.number(); // epoch ms
// one of /api/chat-apps' ids
export const ChatAppId = z.string();
export type ChatAppId = z.infer<typeof ChatAppId>;

export const Tone = z.enum(['ok', 'warn', 'bad', 'info', 'idle', '']);
export type Tone = z.infer<typeof Tone>;

// A button the hub describes: a link, or a POST of `body` to `url` (confirm: asked first).
export const Action = z.object({
  type: z.enum(['link', 'post']),
  label: z.string(),
  icon: z.string().nullable().optional(),
  primary: z.boolean().optional(),
  href: z.string().optional(),
  url: z.string().optional(),
  body: z.record(z.string(), z.unknown()).optional(),
  confirm: z.string().nullable().optional(),
});
export type Action = z.infer<typeof Action>;

export const ActivityFilter = z.enum(['all', 'storage', 'companions', 'agents', 'deploys', 'failed']);
export type ActivityFilter = z.infer<typeof ActivityFilter>;

export const Event = z.object({
  at: EpochMs,
  kind: z.string(),
  title: z.string(),
  detail: z.string().optional(),
  to: z.string().nullable().optional(),
  ok: z.boolean().optional(),
  source: z.string().optional(),
  group: ActivityFilter.optional(), // what it is about, on the feed
});
export type Event = z.infer<typeof Event>;

// An agent's one state: online is its container up and the agent answering; starting for a while after its container
// (re)starts; not answering when up but silent; offline when nothing runs.
export const AgentOnline = z.enum(['online', 'starting', 'not answering', 'offline']);
export type AgentOnline = z.infer<typeof AgentOnline>;

export const Container = z.object({
  name: z.string(),
  service: z.string(),
  state: z.string(),
  status: z.string(),
  image: z.string(),
  healthy: z.boolean(),
});
export type Container = z.infer<typeof Container>;

export const Stack = z.object({
  id: z.string(),
  label: z.string(),
  profile: z.string().nullable(),
  role: z.string().nullable(),
  containers: z.array(Container),
  state: AgentOnline.optional(), // an agent's own stack: whether the agent itself answers
});
export type Stack = z.infer<typeof Stack>;

export const Pool = z.object({
  size: z.number(),
  used: z.number(),
  avail: z.number(),
  fs: z.string().optional(), // a storage disk's filesystem as mounted: 'btrfs', 'ext4', …
  converted: EpochMs.optional(), // when its conversion to btrfs finished
});
export type Pool = z.infer<typeof Pool>;

// A disk's ext4 -> btrfs conversion under way (agentctl's state, through the host).
export const Convert = z.object({
  disk: z.string(), // 'pool', or the owner's slug
  state: z.enum(['starting', 'copying', 'waiting', 'switching', 'paused', 'blocked']),
  at: EpochMs,
  why: z.string(), // paused: what stopped it; blocked: the package it waits for
  data: z.number(), // bytes on the ext4 disk when the copy began
  copied: z.number().optional(), // bytes this pass so far
  rate: z.number().optional(), // bytes/s
  eta: z.number().optional(), // s left, 0 unknown
  passes: z.number().optional(), // 1 the bulk copy, more the catch-up passes
  fresh: z.boolean().optional(), // the pass began on an empty image: copied / data is how far it is
  busy: z.array(z.string()).optional(), // while waiting: the agents mid-turn
  agents: z.array(z.string()).optional(),
  running: z.boolean().optional(), // its job runs
});
export type Convert = z.infer<typeof Convert>;
