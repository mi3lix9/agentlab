// What `agentctl install` tells its steps and where it looks: the host's paths, the variables of the host/install/ steps.
import { basename, resolve } from 'node:path';
import { portsOnly, privateNetwork, type Cluster } from '@/core/config.ts';
import { CHECKOUT, REPO, sizeBytes } from '@/core/util.ts';
import { render } from '@/features/stacks/index.ts';
import { SYSBOX_VERSION } from './preflight.ts';

// Where the host runs agentctl and the host programs from (cli/agentctl, the launcher, keeps these current).
export const BUN = '/opt/agentlab/bun/current/bun';
export const RELEASE = '/opt/agentlab/releases/current';
// The host's Valkey (from the pinned image's binary, as agentlab-queue.service runs it), for queues outside Docker.
export const HOST_VALKEY = '/opt/agentlab/valkey/valkey-server';

// The environment the install steps run in: what this process has, plus what they are told about this cluster.
export const stepEnv = (cfg: Cluster, configPath: string): Record<string, string | undefined> => ({
  ...process.env,
  ...stepVars(cfg, configPath),
});

// What the install steps are told about this cluster, apart from the environment they inherit.
export const stepVars = (cfg: Cluster, configPath: string): Record<string, string> => {
  const total = sizeBytes(cfg.limits.total_memory);
  return {
    AGENTLAB_REPO: REPO,
    AGENTLAB_CHECKOUT: CHECKOUT,
    AGENTLAB_BUN: BUN,
    AGENTLAB_RELEASE: RELEASE,
    AGENTLAB_VALKEY: HOST_VALKEY,
    AGENTLAB_CONFIG: resolve(configPath),
    AGENTLAB_DATA: cfg.data,
    AGENTLAB_DEPLOY: cfg.deploy,
    AGENTLAB_ISOLATION: cfg.isolation,
    AGENTLAB_SYSBOX_VERSION: SYSBOX_VERSION,
    AGENTLAB_INGRESS: cfg.auth.ingress,
    AGENTLAB_CF_NETWORK: privateNetwork(cfg) ? 'private' : '',
    AGENTLAB_HUB_PORT: String(cfg.auth.hub_port),
    AGENTLAB_NETBIRD_URL: cfg.auth.netbird.management_url,
    AGENTLAB_ANDROID: cfg.android.enabled ? '1' : '',
    AGENTLAB_SYSTEM_IMAGE: cfg.android.system_image,
    AGENTLAB_IOS: cfg.ios.enabled ? '1' : '',
    AGENTLAB_IOS_RUNTIME: cfg.ios.runtime,
    ...(cfg.backups.recipient ? { AGENTLAB_BACKUP_AGE: '1' } : {}), // only then: the units' key stays the same without
    AGENTLAB_MEMORY_MAX: String(total),
    AGENTLAB_MEMORY_SWAP: String(Math.floor(total / 6)),
    AGENTLAB_MEMORY_HIGH: String(Math.floor(total * 0.98)), // further below, a runaway crawls there and is never killed
    AGENTLAB_SERVE: portsOnly(cfg) ? '' : '1',
    AGENTLAB_SERVE_EXTRA: render
      .tailnetServes(cfg)
      .map((s) => `${s.https}=${s.target}`)
      .join(' '),
    AGENTLAB_COOLIFY_TOKEN: cfg.coolify.token_file,
    AGENTLAB_COOLIFY_URL: cfg.coolify.url,
    AGENTLAB_COOLIFY_DOMAIN: cfg.coolify_domain,
    AGENTLAB_ADMIN_EMAIL: cfg.auth.admins[0] ?? '',
    AGENTLAB_TUNNEL_TOKEN: `${cfg.data}/secrets/cloudflare-tunnel.token`,
    AGENTLAB_TUNNEL_PROTOCOL: cfg.cloudflare.protocol,
  };
};

// Where the unit steps write.
export interface InstallTarget {
  units: string;
  disks: string;
  valkey: string;
}

export const TARGET: InstallTarget = {
  units: '/etc/systemd/system',
  disks: '/usr/local/lib/agentlab/agentlab-disks',
  valkey: '/opt/agentlab/valkey',
};
export const SLICE = 'agentlab.slice';
export const ENABLED = [
  'agentlab-disks.service',
  'agentlab-queue.service',
  'agentlab-throttle.service',
  'agentlab-watch.service',
];
export const UNIT_STEPS = ['15-valkey.sh', '70-units.sh'];
export const UNITS_VERIFIED = 'units';

// The unit files of agentlab and cloudflared in a folder of units.
export const isUnitFile = (name: string): boolean => /^(agentlab|cloudflared)/.test(name);

// Whether the slice and the units the steps start are all running and enabled, from what systemd said of them.
export const unitsAllRunning = (active: string[], enabled: string[]): boolean =>
  active.length === ENABLED.length + 1 &&
  active.every((l) => l === 'active') &&
  enabled.length === ENABLED.length &&
  enabled.every((l) => l === 'enabled');

// The steps of host/install/ are named NN-name.sh.
export const isStepFile = (name: string): boolean => /^\d\d-.*\.sh$/.test(name);

export const stepName = (path: string): string => basename(path).slice(3, -3);
