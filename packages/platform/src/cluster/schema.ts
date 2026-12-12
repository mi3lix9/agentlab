// cluster.json: the resolved cluster.toml agentctl writes, the only config the gate, hub, edge, host and agents read.
import { z } from 'zod';
import { accountProblem, CHAT_APPS } from '@agentlab/core/chat-apps';
import { CHANNEL_ID } from '@agentlab/core/names';

// The x86sim runtime [ios] names by default: its folder under <data>/shared/ios/runtimes.
export const DEFAULT_IOS_RUNTIME = 'ios-27.2-24B8117-arm64';

export const AUTH_MODES = ['cloudflare-access', 'tailscale', 'tinyauth', 'none'] as const;
export const INGRESSES = ['cloudflared', 'tailscale', 'public', 'loopback'] as const;

export const Agent = z.object({
  id: z.string(),
  owner: z.string(),
  memory: z.string(),
  cpus: z.number(),
  upstream: z.string(),
  hostname: z.string(),
  image: z.string(), // '' = the cluster's agent image
  publish: z.record(z.string(), z.number().int()), // tool -> host port (one-person setups)
  path: z.string(), // the agent's folder on the host: use it everywhere
  storage_unit: z.string(),
  subnet: z.string(),
  pair_host: z.string(), // '' = app pairing unavailable
  color: z.string(),
});
export type Agent = z.infer<typeof Agent>;

export const Companion = z.object({
  name: z.string(),
  display_name: z.string(),
  agent: z.string(),
});
export type Companion = z.infer<typeof Companion>;

// A chat-app connection of a person's channels service and the companions attached to it (contracts/channels Channel,
// which the service checks again): <data>/state/channels.json is its source of truth.
export const ChannelAttach = z.object({
  companion: z.string(),
  name: z.string(),
  default: z.boolean(),
  triggers: z.array(z.string()),
  access: z.array(z.string()),
  hooks: z.string().nullable(),
  // the companion keys this channel by its app and sees its ids unqualified, as everything it stored keys them
  bare_ids: z.boolean(),
});
export type ChannelAttach = z.infer<typeof ChannelAttach>;

export const ClusterChannel = z
  .object({
    id: z.string().regex(CHANNEL_ID),
    app: z.enum(CHAT_APPS),
    owner: z.string(), // the person (person() of an agent owner)
    label: z.string(),
    attach: z.array(ChannelAttach),
  })
  .superRefine((c, ctx) => {
    const why = accountProblem(c.app, c.attach);
    if (why) ctx.addIssue({ code: 'custom', path: ['attach'], message: why });
  });
export type ClusterChannel = z.infer<typeof ClusterChannel>;

export const Auth = z.object({
  mode: z.enum(AUTH_MODES),
  ingress: z.enum(INGRESSES),
  admins: z.array(z.string()),
  allow_domains: z.array(z.string()),
  cloudflare: z.object({
    team: z.string(),
    audience: z.string(),
    network: z.enum(['private', 'public', '']), // '' unless mode is cloudflare-access
    require_warp: z.boolean(),
    https: z.boolean(),
  }),
  tinyauth: z.object({ domain: z.string() }),
  hub_port: z.number().int(),
});
export type Auth = z.infer<typeof Auth>;

export const ClusterJson = z.object({
  name: z.string(),
  domain: z.string(),
  timezone: z.string(),
  data: z.string(),
  deploy: z.enum(['coolify', 'compose']),
  isolation: z.enum(['sysbox', 'unconfined']),
  wsl_autostart: z.boolean(),
  // [wsl] disk_type: a fixed distro disk is never compacted, so no cleanup asks for it
  wsl_disk_type: z.enum(['dynamic', 'fixed']).default('dynamic'),
  auth: Auth,
  hub_domain: z.string(),
  publish_address: z.string(),
  hub: z.object({
    publish: z.number().int(),
    extra_stacks: z.array(z.string()),
    extra_secrets: z.object({ folder: z.string(), map: z.string(), label: z.string() }),
  }),
  coolify_domain: z.string(),
  // where GitHub and Linear webhooks arrive (the gate's hook mode); '' keeps them off
  hooks_domain: z.string().default(''),
  // the published port's requests pass the gate too (its published mode); off keeps the apps trusting the bind address
  publish_via_gate: z.boolean().default(false),
  pair_domain: z.string(),
  // the machine's short tailnet name ('box' for box.tail1234.ts.net), set in cluster.toml or found by agentctl; '' none
  short_host: z.string().default(''),
  short_host_set: z.boolean().default(false), // set in cluster.toml rather than found
  agents: z.array(Agent),
  defaults: z.object({ memory: z.string(), cpus: z.number() }),
  storage: z.object({
    mode: z.enum(['shared', 'per-person']),
    budget: z.string().default('100G'), // everything agentlab writes, together (@agentlab/core/storage)
    pool_size: z.string(),
    pool_image: z.string(),
    person_size: z.string(),
    host_reserve: z.string(),
    filesystem: z.enum(['btrfs', 'ext4']),
  }),
  limits: z.object({
    total_memory: z.string(),
    host_reserve: z.string(),
    throttle: z.object({ agent_gb: z.number(), pool_gb: z.number(), io_psi_max: z.number() }),
  }),
  android: z.object({ enabled: z.boolean(), system_image: z.string() }),
  // x86sim iOS Simulator per agent; runtime = its folder under shared/ios/runtimes
  ios: z
    .object({ enabled: z.boolean(), runtime: z.string() })
    .default({ enabled: false, runtime: DEFAULT_IOS_RUNTIME }),
  backups: z.object({ enabled: z.boolean(), keep_days: z.number().int(), time: z.string() }),
  // the out-of-band watchdog's log (a Windows host's freeze watchdog), whose firings the watcher reports; '' none
  alerts: z.object({ watchdog_log: z.string() }).default({ watchdog_log: '' }),
  companions: z.array(Companion),
  // the people's chat-app channels: a companion's chat apps are the channels it is attached to
  channels: z.array(ClusterChannel).default([]),
  companion_policy: z.object({ self_service: z.boolean(), max_per_agent: z.number().int() }),
  updates: z.object({
    agentlab: z.enum(['off', 'daily']),
    time: z.string(),
    branch: z.string(),
    agent_tools_hours: z.number(),
    wait_hours: z.number(),
    on_busy: z.enum(['defer', 'resume']),
  }),
  // the host agent, when it is on (HostAgentJson); its folder holds its home
  host_agent: z.looseObject({ id: z.string(), folder: z.string().optional() }).optional(),
});
export type ClusterJson = z.infer<typeof ClusterJson>;

type Addressed = Pick<ClusterJson, 'domain' | 'short_host' | 'hub_domain' | 'hub' | 'auth'>;

// The host for a plain-http link: the short tailnet name in place of the machine's full one, any other host as it is.
export function shortened(c: Pick<ClusterJson, 'domain' | 'short_host'>, host: string): string {
  const name = host.toLowerCase();
  if (!c.short_host || !name) return host;
  const full = name === c.domain.toLowerCase() || (name.startsWith(`${c.short_host}.`) && name.endsWith('.ts.net'));
  return full ? c.short_host : host;
}

// host[:port] people reach the hub on: its own name, or on Tailscale the shared MagicDNS name on hub_port.
export function hubAddress(c: Addressed): string {
  if (c.auth.ingress === 'tailscale' && c.hub_domain === c.domain) return `${c.hub_domain}:${c.auth.hub_port}`;
  return c.hub_domain;
}

// The hub's address (on the short name when it is on a published port) and the same on the full name; HTTPS stays
// on the full name, which its certificate names.
export function hubUrls(c: Addressed): { url: string; full: string } {
  if (!c.hub.publish) return { url: `https://${hubAddress(c)}`, full: `https://${hubAddress(c)}` };
  return { url: `http://${c.short_host || c.domain}:${c.hub.publish}`, full: `http://${c.domain}:${c.hub.publish}` };
}

// The agent a companion belongs to, by the companion's name; undefined for no such companion.
export function companionAgent(cluster: ClusterJson, name: string): string | undefined {
  return cluster.companions.find((c) => c.name === name)?.agent;
}
