import { afterEach, beforeEach, expect, test } from 'bun:test';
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
import { dirname, join } from 'node:path';
import { SECRETS } from '@agentlab/platform/cluster';
import type { Companion } from '@agentlab/core/accounts';
import { READ_TOOLS, TOOLS } from '@agentlab/core/docket-model';
import { REQUESTS_DIR, RESULTS_DIR } from '@agentlab/platform/requests';
import {
  Command,
  CompanionsRecordsClient,
  options,
  run,
  SLACK_MANIFEST,
  SLACK_NEW_APP,
  type Deps,
  type Records,
} from '#backend/src/features/companions/index.ts';
import { ChannelCommand, run as runChannel } from '#backend/src/features/channels/utils/command.ts';
import { Exit } from '#backend/src/core/utils/exit.ts';
import { MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';

let home = '';
let out: string[] = [];
let err: string[] = [];
let stdin = '';
let spawned: { cmd: string[]; cwd: string | undefined }[] = [];
let store: FakeAccounts;

// The Accounts app's records as the command sees them: what it keeps and the checks it makes on a save.
class FakeAccounts implements Records {
  rows: Companion[] = [];
  list(): ReturnType<Records['list']> {
    return Promise.resolve({
      companions: this.rows,
      connectors: [{ name: 'sentry', what: 'Errors' }],
      own: [...TOOLS],
    });
  }
  save(values: Parameters<Records['save']>[0]): ReturnType<Records['save']> {
    const old = values.id ? this.rows.find((p) => p.id === values.id) : undefined;
    const p: Companion = old ?? {
      id: `c${this.rows.length + 1}`,
      name: '',
      handle: '',
      role: '',
      prompt: '',
      model: 'default',
      tools: [],
      connectors: [],
      color: '#5e6ad2',
      container: '',
      created: 1,
    };
    const tools = values.tools ?? p.tools;
    if (tools.some((t) => !(TOOLS as readonly string[]).includes(t))) throw new Exit('companion: Unknown tool.');
    const container = values.container ?? p.container;
    if (container && this.rows.some((q) => q.container === container && q.id !== p.id)) {
      throw new Exit('companion: Not a companion bot of yours, or another companion has it.');
    }
    const kept: Companion = {
      ...p,
      name: values.name ?? p.name,
      handle: values.handle ?? p.handle,
      role: values.role ?? p.role,
      prompt: values.prompt ?? p.prompt,
      model: values.model === 'fast' ? 'fast' : p.model,
      tools: TOOLS.filter((t) => tools.includes(t)),
      connectors: values.connectors ?? p.connectors,
      container,
    };
    this.rows = old ? this.rows.map((q) => (q.id === kept.id ? kept : q)) : [...this.rows, kept];
    return Promise.resolve(kept);
  }
  remove(id: string): Promise<void> {
    this.rows = this.rows.filter((p) => p.id !== id);
    return Promise.resolve();
  }
  byHandle(handle: string): Companion | undefined {
    return this.rows.find((p) => p.handle === handle);
  }
}

const live = (): string => join(home, 'companions.json');
function setLive(value: unknown): void {
  writeFileSync(live(), JSON.stringify(value));
}

function deps(): Deps {
  return {
    home,
    live: live(),
    code: join(home, 'code'),
    state: join(home, 'state'),
    records: store,
    secrets: SECRETS,
    waitMs: 15_000, // generous: a busy box can starve the fake watcher
    createWaitMs: 15_000,
    readStdin: () => Promise.resolve(stdin),
    stdinIsTTY: false,
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    spawn: (cmd, cwd) => {
      spawned.push({ cmd, cwd });
      return Promise.resolve(0);
    },
    now: () => Date.now(),
  };
}

const cmd = (): Command => new Command(deps());
const companion = (argv: string[]): Promise<number> => run(cmd(), argv, (t) => err.push(t));
const printed = (): string => out.join('');

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'companion-'));
  out = [];
  err = [];
  stdin = '';
  spawned = [];
  store = new FakeAccounts();
  setLive([{ name: 'helper' }, { name: 'bad/name' }, { name: 'other' }]);
  mkdirSync(join(home, RESULTS_DIR), { recursive: true });
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

interface Seen {
  mode?: number;
  request?: Record<string, unknown>;
}

// The host's watcher: takes the next request, notes its mode and contents, answers it.
function watcher(answer: { ok: boolean; message?: string }, seen: Seen = {}): Seen {
  const dir = join(home, REQUESTS_DIR);
  const poll = setInterval(() => {
    const file = existsSync(dir) ? readdirSync(dir).find((f) => f.endsWith('.json')) : undefined;
    if (!file) return;
    clearInterval(poll);
    const path = join(dir, file);
    seen.mode = statSync(path).mode & 0o777;
    const request = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    seen.request = request;
    rmSync(path);
    const result = {
      id: request['id'],
      action: request['action'],
      companion: request['companion'],
      ok: answer.ok,
      message: answer.message ?? '',
      at: Date.now(),
    };
    writeFileSync(join(home, RESULTS_DIR, file), JSON.stringify(result));
  }, 20);
  return seen;
}

// What the request asked, without its id and time.
function asked(seen: Seen): Record<string, unknown> {
  const { id: _id, at: _at, ...rest } = seen.request ?? {};
  return rest;
}

test('names come from the live list, and none without it', async () => {
  expect(
    (await new Command(deps()).main(['list']).then(() => printed())).split('\n').filter((l) => l.startsWith('helper')),
  ).toHaveLength(1);
  setLive([{ name: 'scout' }, { name: 'helper' }]);
  out = [];
  await companion(['list']);
  expect(printed()).toContain('scout: no status yet');
  expect(await companion(['status', '../etc'])).toBe(1);
  rmSync(live());
  out = [];
  await companion(['list']);
  expect(printed()).toContain('No companions belong to this agent yet');
});

test('restart writes the request and prints the answer', async () => {
  const seen = watcher({ ok: true, message: 'running' });
  expect(await companion(['restart', 'helper'])).toBe(0);
  expect(printed()).toContain('"message": "running"');
  expect(asked(seen)).toEqual({ companion: 'helper', action: 'restart' });
  expect(printed()).toContain('companion status helper');
});

test('a failed action exits non-zero, and silence times out with the request left queued', async () => {
  watcher({ ok: false, message: 'no such container' });
  expect(await companion(['stop', 'helper'])).toBe(1);
  expect(err.join('')).toContain('no such container');
  const quiet = new Command({ ...deps(), waitMs: 300 });
  expect(await run(quiet, ['stop', 'helper'], (t) => err.push(t))).toBe(1);
  expect(err.join('')).toContain('the request stays queued');
  expect(readdirSync(join(home, REQUESTS_DIR))).toHaveLength(1);
});

test('a secret comes from stdin in a private file, and is dropped if unanswered', async () => {
  stdin = 'Jira at acme.example\n';
  const seen = watcher({ ok: true });
  expect(await companion(['secret', 'helper', 'work-tools.md'])).toBe(0);
  expect(seen.mode).toBe(0o600);
  expect(asked(seen)).toEqual({
    companion: 'helper',
    action: 'secret',
    key: 'work-tools.md',
    value: 'Jira at acme.example',
  });
  stdin = '123';
  const quiet = new Command({ ...deps(), waitMs: 300 });
  expect(await run(quiet, ['secret', 'helper', 'github-app-id.txt'], (t) => err.push(t))).toBe(1);
  expect(readdirSync(join(home, REQUESTS_DIR))).toEqual([]); // the value is not left on disk
  expect(await companion(['secret', 'helper', '../../etc/passwd'])).toBe(1);
  stdin = '  \n';
  expect(await companion(['secret', 'helper', 'work-tools.md'])).toBe(1);
  expect(err.join('')).toContain('empty value');
});

test("a companion's secrets are its own: a chat app's are its channel's", async () => {
  for (const key of ['bot-token.txt', 'telegram-bot-token.txt', 'owner.txt']) {
    stdin = 'x';
    err = [];
    expect(await companion(['secret', 'helper', key])).toBe(1);
    expect(err.join('')).toContain('`channel secret`');
  }
});

test('a pem key keeps its value as pasted', async () => {
  stdin = '-----BEGIN KEY-----\nabc\n-----END KEY-----\n';
  const seen = watcher({ ok: true });
  expect(await companion(['secret', 'helper', 'github-app-key.pem'])).toBe(0);
  expect(String(asked(seen)['value'])).toContain('-----BEGIN KEY-----\nabc\n-----END KEY-----');
});

test('settings are sent as the object itself', async () => {
  writeFileSync(join(home, 's.json'), '{"mode": "team"}');
  const seen = watcher({ ok: true });
  expect(await companion(['settings', 'helper', `@${join(home, 's.json')}`])).toBe(0);
  expect(asked(seen)).toEqual({ companion: 'helper', action: 'settings', settings: { mode: 'team' } });
  expect(await companion(['settings', 'helper', '[1, 2]'])).toBe(1);
  expect(await companion(['settings', 'helper', '{nope'])).toBe(1);
});

function manifest(name: string, text: string): void {
  mkdirSync(dirname(join(home, 'code', name, SLACK_MANIFEST)), { recursive: true });
  writeFileSync(join(home, 'code', name, SLACK_MANIFEST), text);
}

test('create --bot asks the host for its bot, then points to a channel to attach it to', async () => {
  const seen = watcher({ ok: true });
  expect(await companion(['create', 'scout', '--display-name', 'Scout Bot', '--bot'])).toBe(0);
  expect(asked(seen)).toEqual({ companion: 'scout', action: 'create', displayName: 'Scout Bot' });
  expect(printed()).toContain(`checkout: ${join(home, 'code', 'scout')}`);
  expect(printed()).toContain('channel attach <id> scout');
  expect(store.byHandle('scout')?.container).toBe('scout');
});

test('the manifest command gives a renamed link and the YAML to paste', async () => {
  manifest(
    'helper',
    '# comment\ndisplay_information:\n  name: Companion\nfeatures:\n  bot_user:\n    display_name: Companion\n' +
      'oauth_config:\n  scopes:\n    bot:\n      - chat:write\n',
  );
  expect(await companion(['manifest', 'helper', '--display-name', 'Helper Bot'])).toBe(0);
  const link = printed()
    .split('\n')
    .find((line) => line.startsWith(SLACK_NEW_APP));
  const yaml = decodeURIComponent((link ?? '').slice(SLACK_NEW_APP.length));
  expect(yaml).toContain('  name: "Helper Bot"');
  expect(yaml).toContain('    display_name: "Helper Bot"');
  expect(yaml).not.toContain('# comment');
  expect(yaml).toContain('- chat:write');
  expect(printed().endsWith('      - chat:write\n')).toBe(true); // or paste this
});

test("a companion with no app and no checkout yet gets the template's Slack app, under its record's name", async () => {
  expect(await companion(['create', 'qa', '--display-name', 'QA Bot'])).toBe(0);
  out = [];
  expect(await companion(['manifest', 'qa'])).toBe(0);
  const link = printed()
    .split('\n')
    .find((line) => line.startsWith(SLACK_NEW_APP));
  const yaml = decodeURIComponent((link ?? '').slice(SLACK_NEW_APP.length));
  expect(yaml).toContain('  name: "QA Bot"');
  expect(yaml).toContain('    display_name: "QA Bot"');
  expect(yaml).toContain('- app_mentions:read');
  expect(yaml).not.toContain('# Slack app');
  expect(await companion(['manifest', 'nobody'])).toBe(1);
  expect(err.join('')).toContain('no companion "nobody"');
});

test('a companion with no bot goes on its first channel: the host makes its bot, and its record names it', async () => {
  expect(await companion(['create', 'qa', '--display-name', 'QA'])).toBe(0);
  const seen = watcher({ ok: true });
  const channels = new ChannelCommand(deps(), new Command(deps()));
  expect(await runChannel(channels, ['attach', 'home-slack', 'qa'], (t) => err.push(t))).toBe(0);
  expect(asked(seen)).toMatchObject({ channel: 'home-slack', action: 'channel-attach', companion: 'qa' });
  expect(store.byHandle('qa')?.container).toBe('qa');
});

test('create refuses bad or taken names, and asks the host nothing', async () => {
  for (const name of ['Bad Name', 'a'.repeat(31), 'x', 'helper']) {
    expect(await companion(['create', name, '--bot'])).toBe(1);
  }
  const requests = join(home, REQUESTS_DIR);
  expect(!existsSync(requests) || readdirSync(requests).length === 0).toBe(true);
});

test('a companion without a bot is a record only, then gets one, and goes', async () => {
  writeFileSync(join(home, 'prompt.md'), 'You look for what breaks.');
  const args = ['--display-name', 'QA', '--role', 'Finds bugs', '--prompt', `@${join(home, 'prompt.md')}`];
  expect(await companion(['create', 'qa', ...args, '--model', 'fast'])).toBe(0);
  const requests = join(home, REQUESTS_DIR);
  expect(!existsSync(requests) || readdirSync(requests).length === 0).toBe(true); // no bot asked of the host
  let p = store.byHandle('qa');
  expect([p?.name, p?.role, p?.prompt, p?.model]).toEqual(['QA', 'Finds bugs', 'You look for what breaks.', 'fast']);
  expect(p?.tools).toEqual([...READ_TOOLS]); // reads only, unless told
  expect(p?.container).toBe('');
  expect(printed()).toContain('Mention it on an issue as @qa');
  await companion(['edit', 'qa', '--tools', 'get_issue,comment', '--connectors', 'sentry']);
  p = store.byHandle('qa');
  expect([p?.tools, p?.connectors]).toEqual([['get_issue', 'comment'], ['sentry']]);
  expect(await companion(['edit', 'qa', '--tools', 'merge'])).toBe(1);
  expect(err.join('')).toContain('no tool merge');
  err = [];
  expect(await companion(['restart', 'qa'])).toBe(1);
  expect(err.join('')).toContain('has no bot');
  out = [];
  await companion(['list']);
  expect(printed()).toContain('@qa (QA): no bot, T3 chats here · tools: get_issue, comment');
  const seen = watcher({ ok: true });
  expect(await companion(['bot', 'qa'])).toBe(0); // the same record gets its bot
  expect(asked(seen)).toEqual({ companion: 'qa', action: 'create', displayName: 'QA' });
  expect(store.byHandle('qa')?.container).toBe('qa');
  expect(printed()).toContain('channel attach <id> qa');
  setLive([{ name: 'helper' }, { name: 'qa' }]);
  expect(await companion(['bot', 'qa'])).toBe(1);
  const removed = watcher({ ok: true });
  out = [];
  expect(await companion(['remove', 'qa'])).toBe(0);
  expect(asked(removed)).toEqual({ companion: 'qa', action: 'remove' });
  expect(store.rows).toEqual([]);
  expect(printed()).toContain('Docket no longer asks it');
});

test('a bot companion gets its record with its bot, and an older bot gets one by edit', async () => {
  mkdirSync(join(home, 'code', 'scout'), { recursive: true });
  watcher({ ok: true });
  await companion(['create', 'scout', '--bot', '--role', 'Scouts', '--tools', 'none']);
  expect([store.byHandle('scout')?.container, store.byHandle('scout')?.tools]).toEqual(['scout', []]);
  await companion(['edit', 'helper', '--role', 'Helps']); // a bot from before records: its record is made
  expect([store.byHandle('helper')?.container, store.byHandle('helper')?.role]).toEqual(['helper', 'Helps']);
  out = [];
  await companion(['show', 'helper']);
  expect(printed()).toContain('@helper (Helper, Helps)');
  expect(await companion(['create', 'helper'])).toBe(1);
  expect(err.join('')).toContain('already exists');
});

test('--bot takes no value, and an unknown flag prints the usage', () => {
  expect(options([])).toMatchObject({ displayName: '', bot: false }); // no --bot: no bot
  expect(options(['--bot', '--display-name', 'T'])).toMatchObject({ displayName: 'T', bot: true });
  expect(options(['--display-name', 'T', '--bot'])).toMatchObject({ displayName: 'T', bot: true });
  for (const argv of [['--app', 'telegram'], ['--kind', 'telegram'], ['--display-name']]) {
    expect(() => options(argv)).toThrow(Exit);
  }
});

test('the status line', () => {
  mkdirSync(join(home, 'state', 'helper'), { recursive: true });
  writeFileSync(
    join(home, 'state', 'helper', 'status.json'),
    JSON.stringify({ heartbeat: Date.now() - 30 * SECOND_MS, error: 'boom' }),
  );
  const line = cmd().oneLine('helper');
  expect(line.startsWith('helper: running · heartbeat 30 s ago')).toBe(true);
  expect(line).toContain('last error: boom');
  expect(cmd().oneLine('other')).toContain('no status yet');
  writeFileSync(
    join(home, 'state', 'helper', 'status.json'),
    JSON.stringify({ state: 'down', at: new Date(Date.now() - 3 * 3600_000).toISOString() }),
  );
  expect(cmd().oneLine('helper')).toBe('helper: down · heartbeat 3 h ago');
  writeFileSync(
    join(home, 'state', 'helper', 'status.json'),
    JSON.stringify({ heartbeat: 0, at: Date.now() - 5 * MINUTE_MS }), // no heartbeat yet: the write time says
  );
  expect(cmd().oneLine('helper')).toBe('helper: running · heartbeat 5 min ago');
});

test("show prints the prompt's lines, without one after its last newline", async () => {
  writeFileSync(join(home, 'prompt.md'), 'First line.\nSecond line.\n');
  expect(await companion(['create', 'qa', '--prompt', `@${join(home, 'prompt.md')}`])).toBe(0);
  out = [];
  expect(await companion(['show', 'qa'])).toBe(0);
  expect(printed().endsWith('  prompt:\n    First line.\n    Second line.\n')).toBe(true);
});

test('logs tail the bot log, and test runs bun install then bun test in its checkout', async () => {
  mkdirSync(join(home, 'state', 'helper', 'logs'), { recursive: true });
  writeFileSync(join(home, 'state', 'helper', 'logs', 'companion.log'), 'hi\n');
  expect(await companion(['logs', 'helper', '-f'])).toBe(0);
  expect(spawned[0]?.cmd).toEqual(['tail', '-n', '200', '-F', join(home, 'state', 'helper', 'logs', 'companion.log')]);
  expect(await companion(['logs', 'other'])).toBe(1); // no log yet
  expect(await companion(['test', 'helper'])).toBe(1); // no checkout
  mkdirSync(join(home, 'code', 'helper'), { recursive: true });
  writeFileSync(join(home, 'code', 'helper', 'package.json'), '{}');
  spawned = [];
  expect(await companion(['test', 'helper'])).toBe(0);
  expect(spawned.map((s) => s.cmd.slice(1))).toEqual([['install', '--frozen-lockfile'], ['test']]);
  expect(spawned.every((s) => s.cwd === join(home, 'code', 'helper'))).toBe(true);
});

test('a wrong command prints the usage and exits 2', async () => {
  expect(await companion(['frobnicate'])).toBe(2);
  expect(err.join('')).toContain('companion list');
});

test('the records come from the Accounts app with the agent key; its refusal and its silence are said as such', async () => {
  mkdirSync(join(home, '.config', 'agent'), { recursive: true });
  writeFileSync(join(home, '.config', 'agent', 'accounts-key'), 'the-key\n');
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      if (req.headers.get('x-accounts-key') !== 'the-key') return Response.json({ error: 'no key' }, { status: 403 });
      const path = new URL(req.url).pathname;
      if (path === '/api/companions') return Response.json({ companions: [], connectors: [], own: [...READ_TOOLS] });
      if (path === '/api/companions/save') {
        const body = (await req.json()) as { handle?: string };
        if (body.handle === 'taken') return Response.json({ error: '@taken is taken.' }, { status: 400 });
      }
      return Response.json({ error: 'not found' }, { status: 404 });
    },
  });
  const url = `http://127.0.0.1:${server.port}`;
  try {
    expect(await failure(CompanionsRecordsClient.make(url, join(home, 'elsewhere')).list())).toBe('companion: no key');
    const records = CompanionsRecordsClient.make(url, home);
    expect((await records.list()).own).toEqual([...READ_TOOLS]);
    expect(await failure(records.save({ handle: 'taken' }))).toBe('companion: @taken is taken.');
  } finally {
    await server.stop(true);
  }
  // the same port, now closed: a refused connection (a fixed port may hang rather than refuse on WSL's network)
  expect(await failure(CompanionsRecordsClient.make(url).list())).toContain('the Accounts app does not answer');
});

// The message an Exit carries, from a call that must fail.
async function failure(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (error) {
    if (error instanceof Exit) return error.message;
    throw error;
  }
  throw new Error('the call did not fail');
}
