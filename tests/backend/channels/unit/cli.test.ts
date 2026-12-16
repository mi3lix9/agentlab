// The agent's `channel` command: each change is one request file of the right shape, a secret's value comes from stdin
// and is followed by a reconnect, and bad input never reaches the host.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SECRETS } from '@agentlab/platform/cluster';
import { REQUESTS_DIR, RESULTS_DIR } from '@agentlab/platform/requests';
import { ChannelCommand, run, USAGE } from '#backend/src/features/channels/utils/command.ts';
import { Command, type Deps } from '#backend/src/features/companions/index.ts';
import type { Apis } from '#backend/src/features/channels/utils/tokens.ts';

let home = '';
let err: string[] = [];
let stdin = '';
let seen: { mode: number; request: Record<string, unknown> }[] = [];
let answer = { ok: true, message: 'done' };
let poll: ReturnType<typeof setInterval> | undefined;

function deps(): Deps {
  return {
    home,
    live: join(home, 'companions.json'),
    code: join(home, 'code'),
    state: join(home, 'state'),
    records: {
      list: () => Promise.resolve({ companions: [], connectors: [], own: [] }),
      save: () => Promise.reject(new Error('not used')),
      remove: () => Promise.resolve(),
    },
    secrets: SECRETS,
    waitMs: 15_000,
    createWaitMs: 15_000,
    readStdin: () => Promise.resolve(stdin),
    stdinIsTTY: false,
    out: () => {},
    err: (t) => err.push(t),
    spawn: () => Promise.resolve(0),
    now: () => Date.now(),
  };
}

let out: string[] = [];
let slack: ReturnType<typeof Bun.serve>;
let apis: Apis;
beforeAll(() => {
  // Slack's auth.test: one good bot token
  slack = Bun.serve({
    port: 0,
    fetch: (req) =>
      req.headers.get('authorization') === 'Bearer xoxb-secret'
        ? Response.json({ ok: true, team: 'Example', user: 'leafy', user_id: 'U0BOT' })
        : Response.json({ ok: false, error: 'invalid_auth' }),
  });
  const base = `http://127.0.0.1:${slack.port}`;
  apis = { slack: base, telegram: base, discord: base };
});
afterAll(async () => {
  await slack.stop(true);
});

const channel = (argv: string[]): Promise<number> => {
  const d = { ...deps(), out: (t: string) => out.push(t) };
  return run(new ChannelCommand(d, new Command(d), apis), argv, (t) => err.push(t));
};

// What each request asked, without its id and time.
const asked = (): Record<string, unknown>[] =>
  seen.map(({ request }) => {
    const { id: _id, at: _at, ...rest } = request;
    return rest;
  });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'channel-'));
  err = [];
  out = [];
  stdin = '';
  seen = [];
  answer = { ok: true, message: 'done' };
  mkdirSync(join(home, RESULTS_DIR), { recursive: true });
  // the host's watcher: takes each request, notes it, answers it
  poll = setInterval(() => {
    const dir = join(home, REQUESTS_DIR);
    for (const file of existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')) : []) {
      const path = join(dir, file);
      const request = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
      seen.push({ mode: statSync(path).mode & 0o777, request });
      rmSync(path);
      const result = {
        id: request['id'],
        action: request['action'],
        companion: '',
        channel: request['channel'],
        ...answer,
        at: 1,
      };
      writeFileSync(join(home, RESULTS_DIR, file), JSON.stringify(result));
    }
  }, 20);
});
afterEach(() => {
  clearInterval(poll);
  rmSync(home, { recursive: true, force: true });
});

test('add, attach, detach, pause, resume, restart and remove are one request each', async () => {
  expect(await channel(['add', 'work-slack', 'slack', '--label', 'Work'])).toBe(0);
  expect(
    await channel([
      'attach',
      'work-slack',
      'leafy',
      '--name',
      'Leafy',
      '--default',
      '--trigger',
      '/leafy',
      '--access',
      'U0X',
    ]),
  ).toBe(0);
  expect(await channel(['detach', 'work-slack', 'leafy'])).toBe(0);
  for (const what of ['pause', 'resume', 'restart']) expect(await channel([what, 'work-slack'])).toBe(0);
  expect(await channel(['remove', 'work-slack'])).toBe(0);
  expect(asked()).toEqual([
    { channel: 'work-slack', action: 'channel-create', app: 'slack', label: 'Work' },
    {
      channel: 'work-slack',
      action: 'channel-attach',
      companion: 'leafy',
      name: 'Leafy',
      default: true,
      triggers: ['/leafy'],
      access: ['U0X'],
    },
    { channel: 'work-slack', action: 'channel-detach', companion: 'leafy' },
    { channel: 'work-slack', action: 'channel-pause' },
    { channel: 'work-slack', action: 'channel-resume' },
    { channel: 'work-slack', action: 'channel-restart' },
    { channel: 'work-slack', action: 'channel-remove' },
  ]);
});

test('a secret is read from stdin, checked with its app, written private, then the channel reconnects', async () => {
  stdin = 'xoxb-secret\n';
  expect(await channel(['secret', 'work-slack', 'bot-token.txt'])).toBe(0);
  expect(out.join('')).toContain('bot-token.txt: Slack bot leafy (U0BOT) in the Example workspace');
  expect(out.join('') + err.join('')).not.toContain('xoxb-secret');
  expect(seen.map((s) => s.mode)).toEqual([0o600, 0o600]);
  expect(asked()).toEqual([
    { channel: 'work-slack', action: 'channel-secret', key: 'bot-token.txt', value: 'xoxb-secret' },
    { channel: 'work-slack', action: 'channel-restart' },
  ]);
  stdin = '  ';
  expect(await channel(['secret', 'work-slack', 'bot-token.txt'])).toBe(1);
  expect(err.at(-1)).toContain('empty value');
});

test('a token its app refuses is never stored', async () => {
  stdin = 'xoxb-wrong\n';
  expect(await channel(['secret', 'work-slack', 'bot-token.txt'])).toBe(1);
  expect(err.at(-1)).toContain('bot-token.txt refused: Slack refused it (invalid_auth)');
  expect(err.join('')).not.toContain('xoxb-wrong');
  stdin = 'xapp-in-the-wrong-place\n';
  expect(await channel(['secret', 'work-slack', 'bot-token.txt'])).toBe(1);
  expect(err.at(-1)).toContain('wrong kind of token');
  expect(seen).toEqual([]);
});

test("the host's refusal is the command's failure", async () => {
  answer = { ok: false, message: "work-slack is not one of your owner's channels" };
  expect(await channel(['pause', 'work-slack'])).toBe(1);
  expect(err.at(-1)).toBe("channel: work-slack is not one of your owner's channels\n");
});

test('bad input never reaches the host', async () => {
  expect(await channel(['add', 'Work Slack', 'slack'])).toBe(1);
  expect(await channel(['add', 'work', 'irc'])).toBe(1);
  expect(await channel(['attach', 'work', 'leafy', '--trigger', 'leafy'])).toBe(1);
  expect(await channel(['attach', 'work', 'Leafy!'])).toBe(1);
  expect(await channel(['attach', 'work', 'leafy', '--colour', 'red'])).toBe(1);
  expect(await channel(['frobnicate'])).toBe(2);
  expect(err.at(-1)).toBe(USAGE);
  expect(seen).toEqual([]);
});
