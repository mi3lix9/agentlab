// Each person's channels service (cluster.json `channels`, from <data>/state/channels.json): its stack (the service,
// its queue, a WhatsApp bridge per WhatsApp channel), its folders, secrets and keys, and the shape of a companion that
// talks to its chat apps through it. Pure render functions, and the files apply makes.
import {
  CHANNELS_PORT,
  CHANNELS_UID,
  companionQueueUser,
  GOWA_PORT,
  inboundQueue,
  outboundQueue,
  SERVICE_QUEUE_USER,
  WEBHOOK_PORT,
  type Channel,
} from '@agentlab/core/channels';
import { PREFIX } from '@agentlab/platform/queue';
import { createHash } from 'node:crypto';
import { isAbsolute, relative } from 'node:path';
import { person, type Cluster, type CompanionCfg } from '@/core/config.ts';
import type { ClusterChannel } from '@agentlab/platform/cluster';
import * as images from './images.ts';
import * as compose from './compose.ts';
import * as release from './layout.ts';
import type { Doc } from '@/core/utils/yaml.ts';

export { CHANNELS_UID };
export const COMPANION_GID = 1000; // companions run as 1000:1000; the service shares their group for the spool and queue
export const STACK_PREFIX = 'agentlab-channels-';
export const KEY_MOUNT = '/channels/key';
export const QUEUE_KEY_MOUNT = '/channels/queue-key';
export const QUEUE_MOUNT = '/channels-queue';
export const ACL_MOUNT = '/acl';
export const SPOOL_MOUNT = '/spool';

export function stackName(who: string): string {
  return `${STACK_PREFIX}${who}`;
}

// The network a person's channels service shares with their companions and the hub.
export function networkOf(who: string): string {
  return `agentlab-channels-${who}`;
}

export function hubAlias(who: string): string {
  return `channels-${who}`;
}

// The people with channels or companions (a companion always talks through its person's service), sorted.
export function people(cfg: Cluster): string[] {
  return [...new Set([...cfg.channels.map((c) => c.owner), ...cfg.companions.map((c) => personOf(cfg, c))])].sort();
}

// The person's companions, sorted.
export function companionsOf(cfg: Cluster, who: string): string[] {
  return cfg.companions
    .filter((c) => personOf(cfg, c) === who)
    .map((c) => c.name)
    .sort();
}

export function channelsOf(cfg: Cluster, who: string): ClusterChannel[] {
  return cfg.channels.filter((c) => c.owner === who);
}

export function dataDir(cfg: Cluster, who: string): string {
  return `${cfg.data}/channels/${who}`;
}

export function spoolDir(cfg: Cluster, who: string): string {
  return `${dataDir(cfg, who)}/spool`;
}

export function secretsOf(cfg: Cluster, id: string): string {
  return `${cfg.data}/secrets/channels/${id}`;
}

export function keysDir(cfg: Cluster, who: string): string {
  return `${cfg.data}/secrets/channels-keys/${who}`;
}

// The service's private key for the person's own button presses on a watch (approvals): only it reads it.
export const APPROVAL_KEY = 'approval.key';

export function approvalKey(cfg: Cluster, who: string): string {
  return `${keysDir(cfg, who)}/${APPROVAL_KEY}`;
}

export function companionKey(cfg: Cluster, who: string, companion: string): string {
  return `${keysDir(cfg, who)}/companions/${companion}.key`;
}

// The password of a Valkey user on the person's channels queue: the service's, or a companion's.
export function queueKey(cfg: Cluster, who: string, user: string): string {
  return `${keysDir(cfg, who)}/queue/${user}.key`;
}

// The queue's ACL file (only Valkey reads it; passwords in it as their SHA-256).
export function aclDir(cfg: Cluster, who: string): string {
  return `${keysDir(cfg, who)}/queue-acl`;
}

export function sessionOf(cfg: Cluster, who: string, id: string): string {
  return `${dataDir(cfg, who)}/whatsapp/${id}`;
}

export function queueName(who: string): string {
  return `channels-${who}`;
}

// The person a companion works for: its agent's owner.
export function personOf(cfg: Cluster, comp: CompanionCfg): string {
  return person(compose.agentOf(cfg, comp).owner);
}

// The channels a companion is attached to, its default first.
export function attachedOf(
  cfg: Cluster,
  comp: CompanionCfg,
): { channel: string; app: string; bare: boolean; default: boolean }[] {
  const mine = channelsOf(cfg, personOf(cfg, comp)).flatMap((c) => {
    const a = c.attach.find((x) => x.companion === comp.name);
    return a ? [{ channel: c.id, app: c.app, bare: a.bare_ids, default: a.default }] : [];
  });
  return [...mine.filter((m) => m.default), ...mine.filter((m) => !m.default)];
}

// A channel as the service sees it (contracts/channels Channel): bare_ids is only the companion's business.
export function serviceChannel(c: ClusterChannel): Channel {
  return {
    id: c.id,
    app: c.app,
    owner: c.owner,
    label: c.label,
    attach: c.attach.map(({ bare_ids: _bare, ...a }) => a),
  };
}

// The service's own view of its channels, as it applies them at start and on change.
export function channelsFile(cfg: Cluster, who: string): string {
  return `${JSON.stringify({ channels: channelsOf(cfg, who).map(serviceChannel) }, null, 2)}\n`;
}

// What a companion's Valkey user may run: BullMQ's reads, writes and scripts, never an admin command or one that lists
// or wipes keys beyond its own.
const COMPANION_COMMANDS =
  '-@all +@read +@write +@scripting +@connection +@transaction -@dangerous -@admin -scan -randomkey -function ' +
  '+info +client|setname +client|getname';

// Each Valkey user of the person's channels queue and its rules, without its password: the service reaches every key;
// each of the person's companions only its inbound queue and its own outbound queue of each channel it is attached to
// now (a move or a detach changes its rules, and the queue restarts with them); no one else anything but a ping (the
// queue's health check).
export function queueAcl(cfg: Cluster, who: string): [string, string][] {
  const keys = (queue: string): string => `~${PREFIX}:${queue}:*`;
  const mine = channelsOf(cfg, who);
  return [
    ['default', 'resetkeys resetchannels -@all +ping'],
    [SERVICE_QUEUE_USER, '~* &* +@all'],
    ...companionsOf(cfg, who).map((name): [string, string] => {
      const out = mine.filter((c) => c.attach.some((a) => a.companion === name));
      const patterns = [keys(inboundQueue(name)), ...out.map((c) => keys(outboundQueue(c.id, name)))];
      return [companionQueueUser(name), `resetkeys ${patterns.join(' ')} resetchannels ${COMPANION_COMMANDS}`];
    }),
  ];
}

// The ACL file Valkey loads: each user on with its password's SHA-256 (the default user with none).
export function aclFile(acl: [string, string][], password: (user: string) => string): string {
  const lines = acl.map(([user, rules]) => {
    const auth = user === 'default' ? 'nopass' : `#${createHash('sha256').update(password(user)).digest('hex')}`;
    return `user ${user} on ${auth} ${rules}`;
  });
  return `${lines.join('\n')}\n`;
}

// A WhatsApp channel's bridge: on that channel's own network with the service, nothing else reaches it.
function gowa(cfg: Cluster, reads: compose.Reads, who: string, c: ClusterChannel): Doc {
  return {
    image: reads.images.gowa,
    restart: 'unless-stopped',
    user: `${compose.GOWA_UID}:${compose.GOWA_UID}`,
    entrypoint: ['/app/whatsapp'],
    command: ['rest'],
    working_dir: '/app',
    environment: {
      APP_PORT: String(GOWA_PORT),
      APP_OS: c.label || 'agentlab', // its name in the phone's Linked devices (the label: attaching restarts nothing)
      APP_UI_ENABLED: 'false',
      APP_UI_AUTO_UPDATE: 'false',
      MCP_ENABLED: 'false',
      WHATSAPP_WEBHOOK: `http://channels:${WEBHOOK_PORT}/whatsapp/${c.id}`,
      WHATSAPP_WEBHOOK_EVENTS: compose.GOWA_EVENTS,
      WHATSAPP_WEBHOOK_IGNORE_JIDS: 'status@broadcast',
      WHATSAPP_AUTO_MARK_READ: 'false',
      WHATSAPP_AUTO_DOWNLOAD_MEDIA: 'false',
      WHATSAPP_FULL_HISTORY_SYNC: 'false',
      WHATSAPP_PRESENCE_ON_CONNECT: 'unavailable',
      WHATSAPP_PRESENCE_PULSE_ENABLED: 'false',
      TZ: cfg.timezone,
    },
    volumes: [`${sessionOf(cfg, who, c.id)}:/app/storages`, `${secretsOf(cfg, c.id)}/whatsapp-gowa.env:/app/.env:ro`],
    tmpfs: [`/app/statics:uid=${compose.GOWA_UID},gid=${compose.GOWA_UID},mode=0700`], // QR codes and media: never kept
    networks: { [`wa-${c.id}`]: { aliases: [`gowa-${c.id}`] } },
    mem_limit: cfg.limits.service_memory,
    healthcheck: {
      test: ['CMD', 'wget', '-qO-', `http://127.0.0.1:${GOWA_PORT}/health`],
      interval: '30s',
      timeout: '5s',
      retries: 3,
    },
  };
}

// The person's channels stack: the service (as 10003, in the companions' group), its queue, and the bridges.
export function stack(cfg: Cluster, reads: compose.Reads, who: string): Doc {
  const mine = channelsOf(cfg, who);
  const whatsapp = mine.filter((c) => c.app === 'whatsapp');
  // its companions call it `channels`; the hub, on every person's channels network, by the person's own name
  const networks: Doc = { [networkOf(who)]: { aliases: ['channels', hubAlias(who)] }, default: {} };
  for (const c of whatsapp) networks[`wa-${c.id}`] = { aliases: ['channels'] };
  const service: Doc = {
    ...(images.local(cfg)
      ? { image: images.ref(cfg, 'channels'), pull_policy: 'never' }
      : { image: images.ref(cfg, 'channels') }),
    restart: 'unless-stopped',
    init: true,
    user: `${CHANNELS_UID}:${COMPANION_GID}`,
    // files it saves for a companion stay its group's (the companion reads and clears them)
    entrypoint: ['sh', '-c', `umask 007 && exec bun ${release.CURRENT}/${release.entry('channels')}`],
    working_dir: release.CURRENT,
    environment: {
      CHANNELS_PORT: String(CHANNELS_PORT),
      CHANNELS_DATA: '/data',
      CHANNELS_SECRETS: '/secrets',
      CHANNELS_KEYS: '/keys',
      CHANNELS_QUEUE_KEY: `/keys/queue/${SERVICE_QUEUE_USER}.key`,
      CHANNELS_APPROVAL_KEY: `/keys/${APPROVAL_KEY}`,
      CHANNELS_CONFIG: '/config/channels.json',
      AGENTLAB_QUEUE: compose.QUEUE_SOCKET,
      TZ: cfg.timezone,
    },
    volumes: [
      compose.RELEASES_MOUNT,
      `${dataDir(cfg, who)}:/data`,
      `${cfg.data}/rendered/channels/${who}:/config:ro`,
      `${keysDir(cfg, who)}:/keys:ro`,
      ...mine.map((c) => `${secretsOf(cfg, c.id)}:/secrets/${c.id}:ro`),
      `${compose.queueDir(cfg, queueName(who))}:${compose.QUEUE_MOUNT}`,
    ],
    networks,
    mem_limit: cfg.limits.service_memory,
    depends_on: ['queue'],
    stop_grace_period: '30s',
  };
  // each of its users reaches only its own keys (aclFile); a changed list of users starts it again to load them
  const queue = compose.queue(cfg, reads, queueName(who), CHANNELS_UID, COMPANION_GID, '770');
  const acl = createHash('sha256')
    .update(JSON.stringify(queueAcl(cfg, who)))
    .digest('hex')
    .slice(0, 16);
  const services: Record<string, Doc> = {
    channels: service,
    queue: {
      ...queue,
      command: [...(queue['command'] as string[]), '--aclfile', `${ACL_MOUNT}/users.acl`],
      volumes: [...(queue['volumes'] as string[]), `${aclDir(cfg, who)}:${ACL_MOUNT}:ro`],
      labels: { 'agentlab.queue-acl': acl },
    },
  };
  for (const c of whatsapp) services[`gowa-${c.id}`] = gowa(cfg, reads, who, c);
  const stackNetworks: Doc = compose.external(networkOf(who));
  for (const c of whatsapp) stackNetworks[`wa-${c.id}`] = {};
  return { services, networks: stackNetworks };
}

// What a companion's container gets on top of its own: where its channels are, its key, their queue with its password
// there, its spool folder, and the person's channels network (where the service also asks its hooks).
export function companionShape(
  cfg: Cluster,
  comp: CompanionCfg,
): { environment: Record<string, string>; volumes: string[]; network: string } {
  const who = personOf(cfg, comp);
  const attached = attachedOf(cfg, comp).map(({ channel, app, bare }) => ({ channel, app, bare }));
  return {
    environment: {
      COMPANION_CHANNELS_URL: `http://channels:${CHANNELS_PORT}`,
      COMPANION_CHANNELS: JSON.stringify(attached),
      COMPANION_CHANNELS_KEY: KEY_MOUNT,
      COMPANION_CHANNELS_QUEUE: `${QUEUE_MOUNT}/valkey.sock`,
      COMPANION_CHANNELS_QUEUE_KEY: QUEUE_KEY_MOUNT,
      COMPANION_SPOOL: SPOOL_MOUNT,
    },
    volumes: [
      `${companionKey(cfg, who, comp.name)}:${KEY_MOUNT}:ro`,
      `${queueKey(cfg, who, companionQueueUser(comp.name))}:${QUEUE_KEY_MOUNT}:ro`,
      `${compose.queueDir(cfg, queueName(who))}:${QUEUE_MOUNT}`,
      `${spoolDir(cfg, who)}/${comp.name}:${SPOOL_MOUNT}`,
    ],
    network: networkOf(who),
  };
}

// --- the files apply makes (channels.service.ts makes them) ---------------------------------------------------------

// `path` below `data`, as the path from `data`; throws when it is not below it.
export function belowData(data: string, path: string): string {
  const rel = relative(data, path);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error(`${path} is not below ${data}`);
  return rel;
}

// A person's channel folders as [path, uid, gid, mode], owned as the containers need.
export function wantedFolders(cfg: Cluster, who: string): [string, number, number, number][] {
  const data = dataDir(cfg, who);
  const keys = keysDir(cfg, who);
  const mine = channelsOf(cfg, who);
  return [
    [data, CHANNELS_UID, CHANNELS_UID, 0o700],
    [spoolDir(cfg, who), CHANNELS_UID, COMPANION_GID, 0o2770],
    ...companionsOf(cfg, who).map((c): [string, number, number, number] => [
      `${spoolDir(cfg, who)}/${c}`,
      COMPANION_GID,
      COMPANION_GID,
      0o2770,
    ]),
    [`${data}/whatsapp`, 0, 0, 0o755],
    ...mine
      .filter((c) => c.app === 'whatsapp')
      .map((c): [string, number, number, number] => [
        sessionOf(cfg, who, c.id),
        compose.GOWA_UID,
        compose.GOWA_UID,
        0o700,
      ]),
    // only the service lists these; a companion and a bridge get their one file bind-mounted
    [keys, CHANNELS_UID, CHANNELS_UID, 0o700],
    [`${keys}/companions`, CHANNELS_UID, CHANNELS_UID, 0o700],
    [`${keys}/queue`, CHANNELS_UID, CHANNELS_UID, 0o700],
    [aclDir(cfg, who), CHANNELS_UID, CHANNELS_UID, 0o700],
    ...mine.map((c): [string, number, number, number] => [secretsOf(cfg, c.id), CHANNELS_UID, CHANNELS_UID, 0o700]),
  ];
}

// The queue's users with the group that reads each one's password: the service's by it alone, each companion's by its
// group (mounted into it).
export function queueUsers(cfg: Cluster, who: string): [string, number][] {
  return [
    [SERVICE_QUEUE_USER, CHANNELS_UID],
    ...companionsOf(cfg, who).map((c): [string, number] => [companionQueueUser(c), COMPANION_GID]),
  ];
}
