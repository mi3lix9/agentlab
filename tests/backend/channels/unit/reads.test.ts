// Channels are each person's alone: two people (sara, omar), each agent asking through its own request folder, each
// person's channels service a fake on port 0. Each sees and changes only its owner's channels; another person's
// channel is refused in the words a missing one gets, and none of its state leaks.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ClusterChannel } from '@agentlab/platform/cluster';
import type { ChannelStatus, Directory } from '@agentlab/core/channels';
import { newRequestId } from '@agentlab/platform/requests';
import { intake } from '#backend/src/features/companions/utils/requests.ts';
import type { Reach } from '#backend/src/features/channels/utils/reads.ts';
import { fakeHost, type Fake } from '#tests/backend/support/host/helpers.ts';

const PEOPLE = ['sara-example-com', 'omar-example-com'] as const;
type Who = (typeof PEOPLE)[number];
const OWNER_OF: Record<string, Who> = { sara: 'sara-example-com', omar: 'omar-example-com' };

const attach = (companion: string) => ({
  companion,
  name: companion,
  default: true,
  triggers: [],
  access: [],
  hooks: null,
  bare_ids: false,
});
const CHANNELS: ClusterChannel[] = [
  { id: 'sara-slack', app: 'slack', owner: 'sara-example-com', label: 'Sara work', attach: [attach('helper')] },
  { id: 'sara-wa', app: 'whatsapp', owner: 'sara-example-com', label: 'Sara phone', attach: [] },
  { id: 'omar-slack', app: 'slack', owner: 'omar-example-com', label: 'Omar secret', attach: [attach('boss-bot')] },
  { id: 'omar-wa', app: 'whatsapp', owner: 'omar-example-com', label: 'Omar phone', attach: [] },
];

const status = (id: string, app: ChannelStatus['app']): ChannelStatus => ({
  id,
  app,
  state: 'live',
  reason: null,
  retries: 0,
  attached: [],
  detail: `${id} detail`,
  link: null,
  sinceMs: 0,
  graceUntilMs: 0,
  workspace: '',
  features: [],
});

const directory = (who: string): Directory => ({
  flags: {} as Directory['flags'],
  workspace: `${who} workspace`,
  botUser: 'B',
  owner: 'U0',
  dmOwner: '',
  connected: true,
  paired: true,
  pairingDetail: '',
  connectionError: '',
  colleagues: [{ id: `U-${who}`, name: `colleague of ${who}`, avatar: '' }],
  conversations: [],
  lookups: [],
});

// Each person's service: their control key lists and links their channels, a companion's key reads through them.
const services = new Map<Who, ReturnType<typeof Bun.serve>>();
const linked: { who: Who; body: unknown }[] = [];
const keyOf = (who: Who, name = 'control'): string => `${who}-${name}-key`;

beforeAll(() => {
  for (const who of PEOPLE) {
    const own = CHANNELS.filter((c) => c.owner === who);
    services.set(
      who,
      Bun.serve({
        port: 0,
        fetch: async (req) => {
          const path = new URL(req.url).pathname;
          const auth = req.headers.get('authorization') ?? '';
          const control = auth === `Bearer ${keyOf(who)}`;
          if (path === '/api/channels' && control) return Response.json(own.map((c) => status(c.id, c.app)));
          if (path === '/api/channels/link' && control) {
            linked.push({ who, body: await req.json() });
            return Response.json({ ok: true });
          }
          if (
            path === '/api/channels/query' &&
            own.some((c) => c.attach.some((a) => auth === `Bearer ${keyOf(who, a.companion)}`))
          )
            return Response.json({ result: directory(who), lookups: [] });
          return Response.json({ error: 'refused' }, { status: 403 });
        },
      }),
    );
  }
});
afterAll(async () => {
  for (const s of services.values()) await s.stop(true);
});

const reach: Reach = {
  base: (_host, who) =>
    Promise.resolve(services.has(who as Who) ? `http://127.0.0.1:${services.get(who as Who)?.port}` : ''),
};

let fake: Fake;
let jobs: { agent: string; action: string }[];

beforeEach(() => {
  fake = fakeHost();
  fake.cfg = { ...fake.cfg, channels: CHANNELS };
  jobs = [];
  linked.length = 0;
  for (const who of PEOPLE) {
    const dir = join(fake.host.paths.secrets, 'channels-keys', who);
    mkdirSync(join(dir, 'companions'), { recursive: true });
    writeFileSync(join(dir, 'control.key'), keyOf(who));
    for (const c of CHANNELS.filter((x) => x.owner === who))
      for (const a of c.attach) writeFileSync(join(dir, 'companions', `${a.companion}.key`), keyOf(who, a.companion));
  }
});
afterEach(() => {
  jobs = [];
});

interface Answer {
  ok: boolean;
  message: string;
  data?: unknown;
}

async function ask(agent: string, request: Record<string, unknown>): Promise<Answer> {
  const id = newRequestId();
  const home = join(fake.cfg.agents.find((a) => a.id === agent)?.path ?? '', 'home');
  mkdirSync(join(home, '.agentlab/requests'), { recursive: true });
  writeFileSync(join(home, '.agentlab/requests', `${id}.json`), JSON.stringify({ ...request, id, at: Date.now() }));
  await intake(
    fake.host,
    async (a, r) => {
      jobs.push({ agent: a, action: r.action });
      await Promise.resolve();
    },
    reach,
  );
  const result = join(home, '.agentlab/results', `${id}.json`);
  return existsSync(result) ? (JSON.parse(readFileSync(result, 'utf8')) as Answer) : { ok: true, message: '(a job)' };
}

test("each agent lists only its owner's channels, with their state and which companions are its own", async () => {
  for (const agent of ['sara', 'omar']) {
    const out = await ask(agent, { action: 'channel-list', channel: '' });
    expect(out.ok).toBe(true);
    const rows = out.data as { id: string; state: string; detail: string; attached: { yours: boolean }[] }[];
    const own = CHANNELS.filter((c) => c.owner === OWNER_OF[agent]).map((c) => c.id);
    expect(rows.map((r) => r.id)).toEqual(own);
    expect(rows.every((r) => r.state === 'live' && r.detail === `${r.id} detail`)).toBe(true);
    expect(rows.flatMap((r) => r.attached).every((a) => a.yours)).toBe(true);
    const other = agent === 'sara' ? 'omar' : 'sara';
    expect(JSON.stringify(out)).not.toContain(other); // no id, label, state or companion of the other person
  }
});

test("people comes through the asker's owner's channel only, read with that channel's companion key", async () => {
  const mine = await ask('sara', { action: 'channel-people', channel: 'sara-slack' });
  expect(mine).toMatchObject({ ok: true });
  expect(JSON.stringify(mine.data)).toContain('colleague of sara-example-com');
  const theirs = await ask('sara', { action: 'channel-people', channel: 'omar-slack' });
  const missing = await ask('sara', { action: 'channel-people', channel: 'nobody-slack' });
  expect(theirs).toMatchObject({ ok: false, message: "omar-slack is not one of your owner's channels" });
  expect(missing.message).toBe("nobody-slack is not one of your owner's channels"); // the same words: nothing leaks
  expect(JSON.stringify(theirs)).not.toContain('colleague');
});

test("linking reaches the asker's owner's service only", async () => {
  expect(await ask('sara', { action: 'channel-link', channel: 'sara-wa', phone: '+15550100' })).toMatchObject({
    ok: true,
  });
  expect(linked).toEqual([{ who: 'sara-example-com', body: { channel: 'sara-wa', phone: '+15550100' } }]);
  expect(await ask('sara', { action: 'channel-link', channel: 'omar-wa', phone: '' })).toMatchObject({
    ok: false,
    message: "omar-wa is not one of your owner's channels",
  });
  expect((await ask('sara', { action: 'channel-link', channel: 'sara-slack', phone: '' })).message).toContain(
    'only a WhatsApp one',
  );
  expect(linked).toHaveLength(1);
});

test("attach, detach, move and rename refuse the other person's channel and the other agent's companion; nothing runs", async () => {
  const refusals: [string, Record<string, unknown>, string][] = [
    [
      'sara',
      { action: 'channel-rename', channel: 'omar-slack', label: 'Mine' },
      "omar-slack is not one of your owner's channels",
    ],
    [
      'sara',
      { action: 'channel-move', channel: 'omar-slack', companion: 'helper' },
      "omar-slack is not one of your owner's channels",
    ],
    [
      'sara',
      { action: 'channel-move', channel: 'sara-slack', companion: 'boss-bot' },
      'boss-bot is not one of your companions',
    ],
    [
      'sara',
      {
        action: 'channel-attach',
        channel: 'omar-wa',
        companion: 'helper',
        name: '',
        default: false,
        triggers: [],
        access: [],
      },
      "omar-wa is not one of your owner's channels",
    ],
    [
      'omar',
      {
        action: 'channel-attach',
        channel: 'omar-wa',
        companion: 'helper',
        name: '',
        default: false,
        triggers: [],
        access: [],
      },
      'helper is not one of your companions',
    ],
    [
      'omar',
      { action: 'channel-detach', channel: 'sara-slack', companion: 'helper' },
      "sara-slack is not one of your owner's channels",
    ],
    ['omar', { action: 'channel-pause', channel: 'sara-slack' }, "sara-slack is not one of your owner's channels"],
    [
      'omar',
      { action: 'channel-create', channel: 'sara-slack', app: 'slack', label: 'x' },
      'the channel id sara-slack is not available; pick another',
    ],
  ];
  for (const [agent, request, message] of refusals) {
    const out = await ask(agent, request);
    expect(out).toMatchObject({ ok: false, message });
    expect(JSON.stringify(out)).not.toMatch(/Sara work|Omar secret|detail/);
  }
  expect(jobs).toEqual([]);
  expect(linked).toEqual([]);
});

test('their own move (also to a companion with no bot yet) and rename become jobs', async () => {
  await ask('sara', { action: 'channel-move', channel: 'sara-slack', companion: 'helper' });
  await ask('sara', { action: 'channel-move', channel: 'sara-slack', companion: 'new-bot' });
  await ask('sara', { action: 'channel-rename', channel: 'sara-slack', label: 'Day job' });
  expect(jobs).toEqual([
    { agent: 'sara', action: 'channel-move' },
    { agent: 'sara', action: 'channel-move' },
    { agent: 'sara', action: 'channel-rename' },
  ]);
  expect((await ask('sara', { action: 'channel-rename', channel: 'sara-slack', label: 'x'.repeat(41) })).ok).toBe(
    false,
  );
});

test("a person's service that is down: the list still answers, from the cluster, without states", async () => {
  const down: Reach = { base: () => Promise.resolve('') };
  const id = newRequestId();
  const home = join(fake.cfg.agents.find((a) => a.id === 'sara')?.path ?? '', 'home');
  mkdirSync(join(home, '.agentlab/requests'), { recursive: true });
  writeFileSync(
    join(home, '.agentlab/requests', `${id}.json`),
    JSON.stringify({ action: 'channel-list', channel: '', id, at: 1 }),
  );
  await intake(fake.host, () => Promise.resolve(), down);
  const out = JSON.parse(readFileSync(join(home, '.agentlab/results', `${id}.json`), 'utf8')) as Answer;
  expect(out.message).toContain('not running');
  expect((out.data as { state: unknown }[]).map((r) => r.state)).toEqual([null, null]);
});
