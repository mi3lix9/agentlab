// A valid cluster.json for tests across the workspace: two people, three agents, two companions.
import type { ClusterJson } from './schema.ts';

function agent(id: string, owner: string, n: number): ClusterJson['agents'][number] {
  return {
    id,
    owner,
    memory: '12g',
    cpus: 4,
    upstream: `http://agent-${id}`,
    hostname: `agent-${id}`,
    image: '',
    publish: {},
    path: `/srv/agentlab/agents/${id}`,
    storage_unit: '',
    subnet: `10.207.${n}.0/24`,
    pair_host: `${id}-t3.example.com`,
    color: '',
  };
}

export function exampleCluster(): ClusterJson {
  return {
    name: 'example',
    domain: 'agents.example.com',
    timezone: 'UTC',
    data: '/srv/agentlab',
    deploy: 'coolify',
    isolation: 'sysbox',
    wsl_autostart: false,
    wsl_disk_type: 'dynamic',
    auth: {
      mode: 'cloudflare-access',
      ingress: 'cloudflared',
      admins: ['Admin@example.com'],
      allow_domains: [],
      cloudflare: { team: 'example', audience: 'aud', network: 'private', require_warp: false, https: true },
      tinyauth: { domain: '' },
      hub_port: 8443,
    },
    hub_domain: 'agents-hub.example.com',
    publish_address: '127.0.0.1',
    hub: { publish: 0, extra_stacks: [], extra_secrets: { folder: '', map: '', label: 'Other secrets' } },
    coolify_domain: '',
    hooks_domain: '',
    publish_via_gate: false,
    pair_domain: '{id}-t3.example.com',
    short_host: '',
    short_host_set: false,
    agents: [
      agent('sara', 'sara@example.com', 1),
      agent('sara-side', 'Sara@example.com', 2),
      agent('adam', 'adam@example.com', 3),
    ],
    defaults: { memory: '12g', cpus: 4 },
    storage: {
      mode: 'shared',
      budget: '100g',
      pool_size: '',
      pool_image: '/srv/agentlab/disks/pool.img',
      person_size: '80g',
      host_reserve: '10%',
      filesystem: 'btrfs',
    },
    limits: { total_memory: '96g', host_reserve: '4g', throttle: { agent_gb: 12, pool_gb: 96, io_psi_max: 25 } },
    android: { enabled: true, system_image: 'system-images;android-35;google_apis;x86_64' },
    ios: { enabled: false, runtime: 'ios-27.2-24B8117-arm64' },
    backups: { enabled: true, keep_days: 14, time: '03:30' },
    alerts: { watchdog_log: '' },
    companions: [
      { name: 'helper', display_name: 'Helper', agent: 'sara' },
      { name: 'leafy', display_name: 'Leafy', agent: 'adam' },
    ],
    channels: [],
    companion_policy: { self_service: true, max_per_agent: 0 },
    updates: {
      agentlab: 'daily',
      time: '04:00',
      branch: 'main',
      agent_tools_hours: 6,
      wait_hours: 6,
      on_busy: 'defer',
    },
  };
}
