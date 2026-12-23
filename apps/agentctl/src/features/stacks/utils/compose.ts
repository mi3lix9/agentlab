// What every stack's compose file is built from (render.ts and channels.ts share it): the queue service, external
// networks, GOWA's user and events, and a companion's agent.
import { serverArgs } from '@agentlab/platform/queue';
import type { AgentCfg, Cluster, CompanionCfg } from '@/core/config.ts';
import type { PinnedImage } from './pins.ts';
import * as release from './layout.ts';
import type { Doc } from '@/core/utils/yaml.ts';

// What rendering reads off the machine: the images the stacks run (the pins, less what a rollback holds back), the
// group id of kvm (null without it), whether WSL offers the PC's graphics card, and the NVIDIA driver an agent with
// gpu = true gets (null without one), and the GPU the iOS simulator can use (empty unless [ios] is on).
export interface Reads {
  images: Record<PinnedImage, string>;
  kvm: number | null;
  gpu: boolean;
  nvidia: Nvidia | null;
  iosGpu: Gpu;
  ios: boolean; // agentctl ios install's files are on the host (mounting them missing makes Docker create root folders)
}

// What of the host's GPU an agent gets: render nodes (any vendor), /dev/udmabuf (Intel/AMD share frames through it), and
// NVIDIA's device nodes and driver libraries (from its CDI spec); all empty means the image renders on the CPU.
export interface Gpu {
  render: string[];
  udmabuf: boolean;
  nvidiaDevices: string[];
  nvidiaFiles: string[];
}

// The host's NVIDIA driver as an agent gets it: its device nodes and its libraries and nvidia-smi, read-only. Each
// library is mounted at its soname, since a bind mount can't make the .so.1 symlinks; CDI's hooks can't run under Sysbox.
export interface Nvidia {
  version: string; // 'wsl': Windows' driver, whose files keep their names from one version to the next
  devices: string[];
  volumes: string[];
  libraries: string; // the folder the libraries are in, inside the agent
}

// The PC's graphics card under WSL, and the folder with its drivers.
export const GPU_DEVICE = '/dev/dxg';
export const GPU_DRIVERS = '/usr/lib/wsl';

export const GOWA_UID = 1000; // its storage volume's owner; the image's entrypoint (chown, then su-exec) is skipped
export const GOWA_EVENTS =
  'message,message.edited,message.revoked,device.logged_out,device.temporary_ban,device.reachout_timelock';

// Every stack's queue: Valkey on a unix socket in a folder of the stack's own, mounted at /queue, no network at all.
export const QUEUE_MOUNT = '/queue';
export const QUEUE_SOCKET = `${QUEUE_MOUNT}/valkey.sock`;

// A service of ours runs its program from the releases folder, mounted read-only at its own path: `current` is looked
// at each time the container starts, so a restart is all a code change needs (reload.ts).
export const RELEASES_MOUNT = `${release.DIR}:${release.DIR}:ro`;

// The program a service starts (the entry file of its deploy target), in the current release's folder.
export function fromRelease(target: string): { working_dir: string; command: string[] } {
  return { working_dir: release.CURRENT, command: ['bun', `${release.CURRENT}/${release.entry(target)}`] };
}

export function external(...names: string[]): Doc {
  return Object.fromEntries(names.map((n) => [n, { external: true, name: n }]));
}

// A stack's queue folder on the host: its socket and append-only files.
export function queueDir(cfg: Cluster, name: string): string {
  return `${cfg.data}/queues/${name}`;
}

// The queue service of a stack: Valkey as `uid`:`gid`, with no network, its folder at /queue; a socket open to the
// group when other stacks' services (in that group) use it too.
export function queue(cfg: Cluster, reads: Reads, name: string, uid: number, gid = uid, socketMode = '700'): Doc {
  return {
    image: reads.images.valkey,
    restart: 'unless-stopped',
    user: `${uid}:${gid}`,
    network_mode: 'none',
    command: ['valkey-server', ...serverArgs(QUEUE_SOCKET, QUEUE_MOUNT, socketMode)],
    volumes: [`${queueDir(cfg, name)}:${QUEUE_MOUNT}`],
    environment: { TZ: cfg.timezone },
    mem_limit: cfg.limits.service_memory,
    healthcheck: {
      test: ['CMD', 'valkey-cli', '-s', QUEUE_SOCKET, 'ping'],
      interval: '30s',
      timeout: '5s',
      retries: 3,
    },
  };
}

export function agentOf(cfg: Cluster, comp: CompanionCfg): AgentCfg {
  const found = cfg.agents.find((a) => a.id === comp.agent);
  if (!found) throw new Error(`companion ${comp.name}: no agent ${comp.agent}`);
  return found;
}
