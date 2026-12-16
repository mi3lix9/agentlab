// The channels service as it runs on a homelab: its image, a Valkey, a container network, and the real Slack and
// WhatsApp transports reaching their far ends over that network (fakes.ts), restarted on a channels.db that has both
// channels offline (Slack near its retry cap) and WhatsApp linked under another device. Both channels go live and stay
// live. Needs Docker, the runtime image to test (AGENTLAB_CHANNELS_IMAGE=<tag>) and a release folder it runs the code
// from, mounted read-only like a stack does (AGENTLAB_CHANNELS_RELEASE=<folder>, scripts/ci/release.sh); scripts/check.sh
// channels sets both.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { invoke } from '@agentlab/core';
import {
  channels as api,
  gowaHost,
  SERVICE_QUEUE_USER,
  type Channel,
  type ChannelStatus,
} from '@agentlab/core/channels';
import { Lifecycle, type ChannelPersisted } from '#backend/src/features/channels/machine.ts';
import { openChannels, reposOf } from '#tests/backend/support/channels/db.ts';
import { REPO as ROOT } from '#tests/support/repo.ts';
import { SLACK_HOST, SLACK_PORT } from './fakes.ts';

const RELEASE = process.env['AGENTLAB_CHANNELS_RELEASE'] ?? '';
const IMAGE = RELEASE ? (process.env['AGENTLAB_CHANNELS_IMAGE'] ?? '') : '';
const VALKEY = (JSON.parse(readFileSync(join(ROOT, 'versions.json'), 'utf8')) as { images: { valkey: string } }).images
  .valkey;
const RUN = `channels-live-${process.pid}`;
const USER = `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`;
const CONTROL = 'c'.repeat(64);
const COMPANION_KEY = 'l'.repeat(64);
const QUEUE_KEY = 'q'.repeat(64); // the service's Valkey user's password
const OWNER = '491700000001@s.whatsapp.net'; // FakeGOWA's linked account
const WATCH_S = 5; // the actor's WATCH_MS

const SLACK: Channel = {
  id: 'leafy-slack',
  app: 'slack',
  owner: 'sam',
  label: 'Slack',
  attach: [{ companion: 'leafy', name: 'Leafy', default: true, triggers: [], access: [], hooks: null }],
};
const WHATSAPP: Channel = { ...SLACK, id: 'leafy-whatsapp', app: 'whatsapp', label: 'WhatsApp' };

let dir = '';
let base = '';

function docker(args: string[], check = true): string {
  const p = Bun.spawnSync(['docker', ...args], { stdout: 'pipe', stderr: 'pipe' });
  if (check && p.exitCode !== 0) throw new Error(`docker ${args.slice(0, 2).join(' ')}: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}

function write(path: string, text: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

// channels.db with each channel offline, Slack after 7 retries (the cap is 8), and WhatsApp's session and who linked it.
function staleDb(path: string): void {
  const { db, close } = openChannels(path);
  const repos = reposOf(db);
  for (const [c, retries] of [
    [SLACK, 7],
    [WHATSAPP, 2],
  ] as const) {
    const moves: ChannelPersisted[] = [];
    const life = new Lifecycle(undefined, (s) => {
      moves.push(s);
    });
    life.send({ type: 'SECRETS_SET' });
    life.send({ type: 'DROPPED' });
    for (let n = 0; n < retries; n++) {
      life.send({ type: 'RETRY' });
      life.send({ type: 'DROPPED' });
    }
    repos.channels.sync([c], 1);
    const snapshot = moves.at(-1);
    if (!snapshot) throw new Error('the channel never moved');
    repos.channels.saveSnapshot(c.id, snapshot, 1);
  }
  repos.store.put(WHATSAPP.id, { 'wa:device': 'leafy', 'wa:meta': { owner: OWNER } });
  close();
}

function logs(): string {
  return docker(['logs', '--tail', '80', `${RUN}-channels`], false);
}

async function states(): Promise<ChannelStatus[]> {
  return invoke(api.list, {}, { base, headers: { authorization: `Bearer ${CONTROL}` }, timeoutMs: 5_000 });
}

beforeAll(() => {
  if (!IMAGE) return;
  dir = mkdtempSync(join(tmpdir(), 'channels-live-'));
  const data = join(dir, 'data');
  write(join(dir, 'config', 'channels.json'), JSON.stringify({ channels: [SLACK, WHATSAPP] }));
  write(join(dir, 'keys', 'control.key'), CONTROL);
  write(join(dir, 'keys', 'companions', 'leafy.key'), COMPANION_KEY);
  write(join(dir, 'keys', 'queue', `${SERVICE_QUEUE_USER}.key`), QUEUE_KEY);
  // the queue's users as agentctl renders them: the service reaches every key, the default user only pings
  const hash = createHash('sha256').update(QUEUE_KEY).digest('hex');
  write(
    join(dir, 'acl', 'users.acl'),
    `user default on nopass resetkeys resetchannels -@all +ping\nuser ${SERVICE_QUEUE_USER} on #${hash} ~* &* +@all\n`,
  );
  const slack = join(dir, 'secrets', SLACK.id);
  write(join(slack, 'bot-token.txt'), 'xoxb-fake');
  write(join(slack, 'app-token.txt'), 'xapp-fake');
  write(join(slack, 'owner.txt'), 'U_OWNER');
  write(join(slack, 'api-url.txt'), `http://${SLACK_HOST}:${SLACK_PORT}/api/`);
  write(
    join(dir, 'secrets', WHATSAPP.id, 'whatsapp-gowa.env'),
    `APP_BASIC_AUTH=u:p\nWHATSAPP_WEBHOOK_SECRET=${'f'.repeat(64)}\n`,
  );
  mkdirSync(join(dir, 'queue'));
  staleDb(join(data, 'channels.db'));

  docker(['network', 'create', '--label', 'agentlab.check=1', RUN]);
  const common = ['run', '-d', '--label', 'agentlab.check=1', '--user', USER];
  docker([
    ...common,
    '--name',
    `${RUN}-queue`,
    '--network',
    'none',
    '-v',
    `${dir}/queue:/queue`,
    '-v',
    `${dir}/acl:/acl:ro`,
    VALKEY,
    'valkey-server',
    '--port',
    '0',
    '--unixsocket',
    '/queue/valkey.sock',
    '--unixsocketperm',
    '770',
    '--save',
    '',
    '--aclfile',
    '/acl/users.acl',
  ]);
  docker([
    ...common,
    '--name',
    `${RUN}-fakes`,
    '--network',
    RUN,
    '--network-alias',
    SLACK_HOST,
    '--network-alias',
    gowaHost(WHATSAPP.id),
    '-v',
    `${RELEASE}:/app:ro`,
    '-w',
    '/app',
    '--entrypoint',
    'bun',
    IMAGE,
    'tests/backend/channels/e2e/fakes.ts',
  ]);
  docker([
    ...common,
    '--name',
    `${RUN}-channels`,
    '--network',
    RUN,
    '--network-alias',
    'channels',
    '-p',
    '127.0.0.1::8794',
    '-e',
    'CHANNELS_DATA=/data',
    '-e',
    'CHANNELS_SECRETS=/secrets',
    '-e',
    'CHANNELS_KEYS=/keys',
    '-e',
    'CHANNELS_CONFIG=/config/channels.json',
    '-e',
    'AGENTLAB_QUEUE=/queue/valkey.sock',
    '-v',
    `${data}:/data`,
    '-v',
    `${dir}/config:/config:ro`,
    '-v',
    `${dir}/keys:/keys:ro`,
    '-v',
    `${dir}/secrets:/secrets:ro`,
    '-v',
    `${dir}/queue:/queue`,
    '-v',
    `${RELEASE}:/app:ro`,
    '-w',
    '/app',
    IMAGE,
    'bun',
    'apps/backend/src/entry/channels.ts',
  ]);
  base = `http://${docker(['port', `${RUN}-channels`, '8794/tcp']).split('\n')[0]}`;
});

afterAll(() => {
  if (!IMAGE) return;
  for (const c of ['channels', 'fakes', 'queue']) docker(['rm', '-f', `${RUN}-${c}`], false);
  docker(['network', 'rm', RUN], false);
  rmSync(dir, { recursive: true, force: true });
});

test.skipIf(!IMAGE)(
  'restarted offline, the channels go live on the real transports and stay live',
  async () => {
    let now: ChannelStatus[] = [];
    for (let waited = 0; waited < 90; waited += 2) {
      now = await states().catch(() => []);
      if (now.length === 2 && now.every((s) => s.state === 'live')) break;
      await Bun.sleep(2_000);
    }
    const seen = (): Record<string, string> => Object.fromEntries(now.map((s) => [s.id, `${s.state} ${s.detail}`]));
    expect(seen(), logs()).toEqual({ [SLACK.id]: 'live ', [WHATSAPP.id]: 'live ' });
    // they stay live through watches and Socket Mode pings
    await Bun.sleep((3 * WATCH_S + 2) * 1000);
    now = await states();
    expect(seen(), logs()).toEqual({ [SLACK.id]: 'live ', [WHATSAPP.id]: 'live ' });
    expect(now.map((s) => s.retries)).toEqual([0, 0]);
    // as the companion: its key, and Slack reached through the channel
    const query = { op: 'slackApi', method: 'auth.test', args: {}, owner: false } as const;
    const answer = await invoke(
      api.query,
      { channel: SLACK.id, query },
      { base, headers: { authorization: `Bearer ${COMPANION_KEY}` }, timeoutMs: 15_000 },
    );
    expect(answer.result).toMatchObject({ ok: true, team_id: 'T0FAKE', user_id: 'B0LEAFY' });
  },
  180_000,
);
