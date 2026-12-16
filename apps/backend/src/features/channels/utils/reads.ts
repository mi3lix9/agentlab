// The reads an agent asks of its owner's channels (channel-list, channel-people, channel-link), answered at intake:
// the host calls the owner's own channels service on its network, with the owner's control key, or for a read through a
// channel, the key of a companion attached to it. The person is always the asking agent's owner, never anything the
// request names, so an agent sees and links only its owner's channels.
import { join } from 'node:path';
import { adapter, isChatApp } from '@agentlab/core/chat-apps';
import { person, type ClusterChannel, type ClusterJson } from '@agentlab/platform/cluster';
import { client, type Client } from '@agentlab/core';
import { channels, CHANNELS_PORT, Person, type ChannelStatus } from '@agentlab/core/channels';
import { z } from 'zod';
import type { ChannelRequest } from '@agentlab/platform/requests';
import { fileText } from '@/core/files.ts';
import type { Host } from '@/core/host-context.ts';
import { readMap } from '@/features/secrets/index.ts';

export type Read = [ok: boolean, message: string, data?: unknown];

// How the host reaches a person's channels service: its base URL ('' while it isn't running).
export interface Reach {
  base(host: Host, who: string): Promise<string>;
  fetch?: typeof fetch;
}

const MAX_PEOPLE = 500;
// what `people` takes from a channel's directory
const Who = z.object({ workspace: z.string(), owner: z.string(), colleagues: z.array(Person) });

// The service's container on the person's channels network, and its address there.
export const dockerReach: Reach = {
  async base(host, who) {
    const net = `agentlab-channels-${who}`;
    const ps = await host.run([
      'docker',
      'ps',
      '-q',
      '--filter',
      `network=${net}`,
      '--filter',
      'label=com.docker.compose.service=channels',
    ]);
    const cid = ps.code === 0 ? ps.out.split(/\s+/).find(Boolean) : undefined;
    if (!cid) return '';
    const ip = await host.run([
      'docker',
      'inspect',
      '-f',
      `{{(index .NetworkSettings.Networks "${net}").IPAddress}}`,
      cid,
    ]);
    const addr = ip.out.trim();
    return ip.code === 0 && addr && addr !== '<no value>' ? `http://${addr}:${CHANNELS_PORT}` : '';
  },
};

function keyAt(path: string): string {
  try {
    return fileText(path).trim();
  } catch {
    return '';
  }
}

function ownerOf(cfg: ClusterJson, agent: string): string {
  const owner = cfg.agents.find((a) => a.id === agent)?.owner ?? '';
  return owner ? person(owner) : '';
}

async function api(host: Host, reach: Reach, who: string, key: string): Promise<Client<typeof channels> | null> {
  const base = await reach.base(host, who);
  if (!base || !key) return null;
  return client(channels, {
    base,
    headers: { authorization: `Bearer ${key}` },
    timeoutMs: 5_000, // answered at intake, which other agents' requests wait on
    ...(reach.fetch ? { fetch: reach.fetch } : {}),
  });
}

const NOT_RUNNING = "your owner's channels service is not running right now; try again in a minute";

// Which secrets of a channel are set (names only, never values).
function secretsSet(host: Host, c: ClusterChannel): Record<string, boolean> {
  if (!isChatApp(c.app)) return {};
  const map = readMap(host.secretsMap);
  const { required, optional } = adapter(c.app).secrets;
  const out: Record<string, boolean> = {};
  for (const file of [...required, ...optional]) {
    if (map[`channels/{channel}/${file}`]?.['generated'] === true) continue; // agentctl's own
    out[file] = keyAt(join(host.paths.secrets, 'channels', c.id, file)) !== '';
  }
  return out;
}

function view(host: Host, c: ClusterChannel, s: ChannelStatus | undefined, mine: ReadonlySet<string>): unknown {
  return {
    id: c.id,
    app: c.app,
    label: c.label,
    state: s?.state ?? null,
    reason: s?.reason ?? null,
    detail: s?.detail ?? '',
    // a WhatsApp channel's pairing code or QR image (a data: URL) while the person links it
    linking: s?.link
      ? { state: s.link.state, code: s.link.code ?? '', qr: s.link.qr ?? '', error: s.link.error ?? '' }
      : null,
    attached: c.attach.map((a) => ({
      companion: a.companion,
      yours: mine.has(a.companion), // this agent's (another of the owner's agents' otherwise)
      name: a.name,
      default: a.default,
      triggers: a.triggers,
      access: a.access,
    })),
    secrets: secretsSet(host, c),
  };
}

async function statuses(host: Host, reach: Reach, who: string): Promise<ChannelStatus[] | null> {
  const control = await api(host, reach, who, keyAt(join(host.paths.secrets, 'channels-keys', who, 'control.key')));
  if (!control) return null;
  try {
    return await control.list({});
  } catch {
    return null;
  }
}

export async function list(host: Host, agent: string, reach: Reach = dockerReach): Promise<Read> {
  const cfg = host.cluster();
  const who = ownerOf(cfg, agent);
  const own = cfg.channels.filter((c) => who && c.owner === who);
  const mine = new Set(cfg.companions.filter((c) => c.agent === agent).map((c) => c.name));
  const states = own.length ? await statuses(host, reach, who) : [];
  const data = own.map((c) =>
    view(
      host,
      c,
      states?.find((s) => s.id === c.id),
      mine,
    ),
  );
  const message = states === null ? `${own.length} channels; ${NOT_RUNNING}` : `${own.length} channels`;
  return [true, message, data];
}

// The channel's directory (who is on it), read through a companion attached to it: this agent's, else another of the
// owner's.
export async function people(host: Host, agent: string, request: ChannelRequest, reach = dockerReach): Promise<Read> {
  const cfg = host.cluster();
  const c = cfg.channels.find((x) => x.id === request.channel);
  if (!c) return [false, `${request.channel} is not one of your owner's channels`];
  const mine = new Set(cfg.companions.filter((x) => x.agent === agent).map((x) => x.name));
  const through = c.attach.find((a) => mine.has(a.companion)) ?? c.attach[0];
  if (!through) return [false, `nobody is attached to ${c.id} yet: attach a companion first; people come through it`];
  const key = keyAt(join(host.paths.secrets, 'channels-keys', c.owner, 'companions', `${through.companion}.key`));
  const svc = await api(host, reach, c.owner, key);
  if (!svc) return [false, NOT_RUNNING];
  let directory: z.infer<typeof Who>;
  try {
    const answer = await svc.query({ channel: c.id, query: { op: 'directory' } });
    directory = Who.parse(answer.result);
  } catch {
    return [false, `${c.id} could not say who is on it yet (it may still be connecting)`];
  }
  const colleagues = directory.colleagues.slice(0, MAX_PEOPLE).map((p) => ({ id: p.id, name: p.name }));
  return [
    true,
    `${directory.colleagues.length} people on ${c.id}`,
    { workspace: directory.workspace, owner: directory.owner, people: colleagues },
  ];
}

// Start linking a WhatsApp channel (the caller checked it is the agent's owner's); its pairing code or QR code shows in
// its status.
export async function link(host: Host, request: ChannelRequest, reach = dockerReach): Promise<Read> {
  if (request.action !== 'channel-link') return [false, 'not a link request'];
  const cfg = host.cluster();
  const c = cfg.channels.find((x) => x.id === request.channel);
  if (!c) return [false, `${request.channel} is not one of your owner's channels`];
  if (c.app !== 'whatsapp') return [false, `${c.id} is a ${c.app} channel: only a WhatsApp one links to a phone`];
  const key = keyAt(join(host.paths.secrets, 'channels-keys', c.owner, 'control.key'));
  const control = await api(host, reach, c.owner, key);
  if (!control) return [false, NOT_RUNNING];
  try {
    await control.link({ channel: c.id, phone: request.phone });
  } catch (error) {
    return [false, `the channels service did not start linking ${c.id}: ${(error as Error).message}`];
  }
  return [true, `linking ${c.id} started: its ${request.phone ? 'pairing code' : 'QR code'} shows in its status`];
}
