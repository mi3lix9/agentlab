// Ported from host/tests/test_host.py: AgentRequests. Requests now come as <id>.json (the requests package's form);
// each job a request becomes is run here by the same code the worker runs.
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { newRequestId, type Request } from '@agentlab/platform/requests';
import { requestJobRun as run } from '#backend/src/features/jobs/utils/requests.ts';
import { intake } from '#backend/src/features/companions/utils/requests.ts';
import { NOT_RUNNING, type SettingsCall } from '#backend/src/features/companions/utils/settings-call.ts';
import { patchCompanionSettings, seedSettings, storedSettings } from '#tests/backend/support/hub/companion-settings.ts';
import { Database } from 'bun:sqlite';
import type { RunOptions } from '#backend/src/core/run.ts';
import { fakeHost, fakeJob, readFixture, rejection, testRun, type Fake } from '#tests/backend/support/host/helpers.ts';
import type { Job } from 'bullmq';

const requestJobRun = (host: Fake['host'], job: Job, agent: string, request: Request, legacy?: string) =>
  run(host, testRun, job, agent, request, legacy);

const table = JSON.parse(readFixture('settings_table.json')) as {
  fields: Record<string, unknown>[];
  rows: { key: string; value: unknown; hub: unknown }[];
  file: { values: Record<string, unknown>; text: string };
};

// A fake systemd-run that runs nothing: agentctl's --json reply lands in the unit's log and its exit code in the file.
export function agentctlReplies(fake: Fake, reply: (argv: string[]) => object): void {
  fake.answer = (cmd: string[], _opts: RunOptions) => {
    if (cmd[0] === 'systemd-run') {
      const log = cmd.find((c) => c.startsWith('StandardOutput=append:'))?.slice('StandardOutput=append:'.length) ?? '';
      const rc = cmd[cmd.indexOf('-c') + 2] ?? '';
      const argv = cmd.slice(cmd.indexOf('-c') + 4);
      appendFileSync(log, `${JSON.stringify(reply(argv))}\n`);
      writeFileSync(rc, '0\n');
    }
    return { code: 0, out: '' };
  };
}

let fake: Fake;
let jobs: { agent: string; request: Request }[];
let settingsUp: boolean; // whether the companion's API answers

// The settings call the host makes, served as the companion serves it: over the companion.db in its folder.
const companionSettings: SettingsCall = async (host, name, change) => {
  if (!settingsUp) throw new Error(`${name} ${NOT_RUNNING}`);
  const done = await patchCompanionSettings(join(host.paths.companions, name), change);
  if (done.refused) throw new Error(done.refused.message);
  return done.version ?? 0;
};

beforeEach(() => {
  fake = fakeHost();
  jobs = [];
  settingsUp = true;
  agentctlReplies(fake, () => ({ ok: true, error: '', messages: ['done'] }));
  const docker = fake.answer;
  fake.answer = (cmd, opts) =>
    cmd[0] === 'docker' && cmd[1] === 'ps' ? { code: 0, out: 'companion-x' } : docker(cmd, opts);
});

function home(agent: string): string {
  return join(fake.cfg.agents.find((a) => a.id === agent)?.path ?? '', 'home');
}

// The request written by the agent, taken by the watcher, its job (if any) run; the agent's answer.
async function ask(agent: string, request: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
  const id = newRequestId();
  const dir = join(home(agent), '.agentlab/requests');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.json`);
  writeFileSync(path, JSON.stringify({ ...request, id, at: Date.now() }), { mode: 0o600 }); // as written, valid or not
  await intake(
    fake.host,
    async (a, r) => {
      jobs.push({ agent: a, request: r });
      await requestJobRun(fake.host, fakeJob(`request-${a}-${r.id}`), a, r);
    },
    undefined,
    companionSettings,
  );
  expect(existsSync(path)).toBe(false); // request files are deleted
  return JSON.parse(readFileSync(join(home(agent), '.agentlab/results', `${id}.json`), 'utf8')) as {
    ok: boolean;
    message: string;
  };
}

const agentctlCalls = (): string[][] =>
  fake.calls.filter((c) => c.cmd[0] === 'systemd-run').map((c) => c.cmd.slice(c.cmd.indexOf('-c') + 4));

test('restart of its own companion', async () => {
  const result = await ask('sara', { action: 'restart', companion: 'helper' });
  expect(result.ok).toBe(true);
  expect(fake.calls.map((c) => c.cmd)).toContainEqual(['docker', 'restart', 'companion-x']);
});

test("another agent's companion is refused, and nothing runs", async () => {
  const result = await ask('sara', { action: 'restart', companion: 'boss-bot' });
  expect(result).toMatchObject({ ok: false, message: 'boss-bot is not one of your companions' });
  expect(fake.calls).toEqual([]);
  expect(jobs).toEqual([]);
});

test('create goes through agentctl, as this agent, in a unit of its own', async () => {
  const result = await ask('sara', { action: 'create', companion: 'new-bot', displayName: 'New' });
  expect(result.ok).toBe(true);
  const argv = agentctlCalls().at(-1) ?? [];
  expect(argv.slice(argv.indexOf('create'))).toEqual(['create', 'sara', 'new-bot', '--display-name', 'New']);
  expect(argv[0]).toBe('--json');
  const before = agentctlCalls().length;
  expect((await ask('sara', { action: 'create', companion: 'bad-bot', displayName: ' ' })).ok).toBe(false);
  expect((await ask('sara', { action: 'connect', companion: 'helper', app: 'telegram' })).ok).toBe(false);
  expect(agentctlCalls().length).toBe(before);
});

test("agentctl's no is the agent's answer; a run with no answer is tried again, and the last failure answered", async () => {
  agentctlReplies(fake, () => ({ ok: false, error: 'the cluster allows 2 companions per agent', messages: [] }));
  expect(await ask('sara', { action: 'create', companion: 'third', displayName: 'T' })).toMatchObject({
    ok: false,
    message: 'the cluster allows 2 companions per agent',
  });
  fake.answer = (cmd) =>
    cmd[0] === 'systemd-run' ? { code: 1, out: 'Failed to start transient service unit' } : { code: 0, out: '' };
  const id = newRequestId();
  const request: Request = { id, at: 1, action: 'remove', companion: 'helper' };
  const results = join(home('sara'), '.agentlab/results', `${id}.json`);
  const first = await rejection(requestJobRun(fake.host, fakeJob('r1', {}, 0, 3), 'sara', request));
  expect(first.message).toContain('could not start');
  expect(existsSync(results)).toBe(false); // tries left: no answer yet
  const last = await rejection(requestJobRun(fake.host, fakeJob('r1', {}, 2, 3), 'sara', request));
  expect(last.message).toContain('could not start');
  expect(JSON.parse(readFileSync(results, 'utf8'))).toMatchObject({ ok: false, action: 'remove' });
});

test('a request that is not JSON is answered, not dropped', async () => {
  const id = newRequestId();
  mkdirSync(join(home('sara'), '.agentlab/requests'), { recursive: true });
  writeFileSync(join(home('sara'), '.agentlab/requests', `${id}.json`), 'not json');
  await intake(fake.host, async () => Promise.resolve());
  const result = JSON.parse(readFileSync(join(home('sara'), '.agentlab/results', `${id}.json`), 'utf8')) as {
    ok: boolean;
  };
  expect(result.ok).toBe(false);
});

describe('secrets', () => {
  test('written 0600 into its own folder, and never echoed', async () => {
    const value = 'xoxb-very-secret-value';
    const result = await ask('sara', { action: 'secret', companion: 'helper', key: 'work-tools.md', value });
    expect(result.ok).toBe(true);
    const path = join(fake.host.paths.secrets, 'companions/helper/work-tools.md');
    expect(readFileSync(path, 'utf8').trim()).toBe(value);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(result)).not.toContain(value);
    expect(readFileSync(join(fake.host.paths.watch, 'events.jsonl'), 'utf8')).not.toContain(value);
    expect(jobs).toEqual([]); // a secret never becomes a job
  });

  test('an unknown key and an oversized request are refused', async () => {
    expect((await ask('sara', { action: 'secret', companion: 'helper', key: '../x', value: 'v' })).ok).toBe(false);
    const big = await ask('sara', {
      action: 'secret',
      companion: 'helper',
      key: 'work-tools.md',
      value: 'x'.repeat(64 * 1024 + 10),
    });
    expect(big).toMatchObject({ ok: false, message: 'the request is too large' });
  });

  test("its own are GitHub's and its notes; a chat app's are its channel's", async () => {
    const secret = (key: string) => ask('sara', { action: 'secret', companion: 'helper', key, value: 'v' });
    expect((await secret('work-tools.md')).ok).toBe(true);
    expect((await secret('github-app-id.txt')).ok).toBe(true);
    expect((await secret('agent-key.txt')).ok).toBe(false); // made by apply, never by the agent
    for (const key of ['app-token.txt', 'telegram-bot-token.txt', 'owner.txt']) {
      const result = await secret(key);
      expect(result.ok).toBe(false);
      expect(result.message).toContain('known: github-app-id.txt');
    }
    expect(existsSync(join(fake.host.paths.secrets, 'companions/helper/app-token.txt'))).toBe(false);
  });
});

describe('settings', () => {
  test('sent to the companion, merged into what it has', async () => {
    const folder = join(fake.host.paths.companions, 'helper');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'settings-schema.json'), JSON.stringify(table.fields));
    seedSettings(folder, { org: 'Initech', mode: 'tag' });
    const result = await ask('sara', { action: 'settings', companion: 'helper', settings: { mode: 'team' } });
    expect(result.ok).toBe(true);
    expect(storedSettings(folder)).toEqual({ org: 'Initech', mode: 'team' });
    expect(existsSync(join(folder, 'settings.json'))).toBe(false);
    expect(
      new Map(
        (
          new Database(join(folder, 'companion.db'), { readonly: true })
            .query('select key, by from settings')
            .all() as { key: string; by: string }[]
        ).map((r) => [r.key, r.by]),
      ),
    ).toEqual(
      new Map([
        ['org', 'companion'],
        ['mode', 'agent:sara'],
      ]),
    );
  });

  test('a companion that is not running takes nothing, and the agent is told', async () => {
    const folder = join(fake.host.paths.companions, 'helper');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'settings-schema.json'), JSON.stringify(table.fields));
    settingsUp = false;
    const result = await ask('sara', { action: 'settings', companion: 'helper', settings: { org: 'Acme' } });
    expect(result).toMatchObject({
      ok: false,
      message: 'settings of helper not changed: helper is not running right now; try again in a minute',
    });
    expect(existsSync(join(folder, 'companion.db'))).toBe(false);
  });

  test("checked by the companion's own schema, each refusal named, kept in the companion's table", async () => {
    const folder = join(fake.host.paths.companions, 'helper');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'settings-schema.json'), JSON.stringify(table.fields));
    for (const row of table.rows) {
      for (const f of ['companion.db', 'companion.db-wal', 'companion.db-shm'])
        rmSync(join(folder, f), { force: true });
      const result = await ask('sara', { action: 'settings', companion: 'helper', settings: { [row.key]: row.value } });
      const stored = storedSettings(folder);
      expect([row.key, result.ok]).toEqual([row.key, row.hub !== null]);
      if (row.hub === null) {
        expect(row.key in stored).toBe(false);
        expect(result.message).toContain(`refused: ${row.key} (`);
      } else {
        expect(stored[row.key]).toEqual(row.hub);
      }
    }
    const result = await ask('sara', {
      action: 'settings',
      companion: 'helper',
      settings: { tone: 'brief', org: 'Acme' },
    });
    expect([result.ok, result.message]).toEqual([
      false,
      'settings of helper updated: org; refused: tone (not one of its settings)',
    ]);
    const attach = {
      companion: 'helper',
      name: 'H',
      default: true,
      triggers: [],
      access: [],
      hooks: null,
      bare_ids: false,
    };
    fake.cfg = {
      ...fake.cfg,
      channels: [
        { id: 'sara-telegram', app: 'telegram', owner: 'sara-example-com', label: 'Telegram', attach: [attach] },
      ],
    };
    const telegram = await ask('sara', { action: 'settings', companion: 'helper', settings: { access: ['bad id'] } });
    expect(telegram.message).toContain('Not a Telegram person'); // the reason names the companion's home app
    for (const f of ['companion.db', 'companion.db-wal', 'companion.db-shm']) rmSync(join(folder, f), { force: true });
    await ask('sara', { action: 'settings', companion: 'helper', settings: table.file.values });
    expect(storedSettings(folder)).toEqual(table.file.values);
  });
});

test('a bad companion name is answered, not dropped', async () => {
  for (const bad of ['Helper', 'a'.repeat(31), 'x', '-helper']) {
    const id = newRequestId();
    mkdirSync(join(home('sara'), '.agentlab/requests'), { recursive: true });
    writeFileSync(
      join(home('sara'), '.agentlab/requests', `${id}.json`),
      JSON.stringify({ id, at: 1, action: 'create', companion: bad, displayName: 'X' }),
    );
    await intake(fake.host, async () => Promise.resolve());
    const result = JSON.parse(readFileSync(join(home('sara'), '.agentlab/results', `${id}.json`), 'utf8')) as {
      ok: boolean;
      message: string;
    };
    expect(result.ok).toBe(false);
    expect(result.message).toContain('is no companion name');
  }
  expect(fake.calls).toEqual([]);
});

test('an agent still on the Python image is answered in the old form, until its update', async () => {
  const folder = join(home('sara'), '.agentlab/requests');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'restart~companion~helper'), JSON.stringify({ at: 1 }));
  writeFileSync(join(folder, 'secret~companion~helper'), JSON.stringify({ key: 'work-tools.md', value: 'xoxb-old' }));
  writeFileSync(join(folder, 'create~companion~later.tmp'), '{"display_name": "La'); // the old command still writing
  const legacies: (string | undefined)[] = [];
  await intake(fake.host, async (a, r, legacy) => {
    legacies.push(legacy);
    await requestJobRun(fake.host, fakeJob(`request-${a}-${r.id}`), a, r, legacy);
  });
  expect(readdirSync(folder)).toEqual(['create~companion~later.tmp']);
  expect(legacies).toEqual(['restart~companion~helper']);
  const old = (name: string) =>
    JSON.parse(readFileSync(join(home('sara'), '.agentlab/results', `${name}.json`), 'utf8')) as Record<
      string,
      unknown
    >;
  expect(old('restart~companion~helper')).toMatchObject({ action: 'restart', companion: 'helper', ok: true });
  expect(old('secret~companion~helper')).toMatchObject({ action: 'secret', ok: true });
  expect(JSON.stringify(old('secret~companion~helper'))).not.toContain('xoxb-old');
  expect(readFileSync(join(fake.host.paths.secrets, 'companions/helper/work-tools.md'), 'utf8')).toBe('xoxb-old\n');
});

test("an agent's broken results folder never stops another agent's requests, nor runs a finished job again", async () => {
  const results = join(home('sara'), '.agentlab/results');
  mkdirSync(join(home('sara'), '.agentlab/requests'), { recursive: true });
  symlinkSync('/etc', results);
  const sara = newRequestId();
  writeFileSync(
    join(home('sara'), '.agentlab/requests', `${sara}.json`),
    JSON.stringify({ id: sara, at: 1, action: 'settings', companion: 'helper', settings: { tone: 'calm' } }),
  );
  const result = await ask('omar', { action: 'restart', companion: 'boss-bot' });
  expect(result.ok).toBe(true);
  const feed = fake.host.events.list(['companion']).map((e) => [e.title, e.detail]);
  expect(feed).toContainEqual([
    'sara: settings helper',
    'settings of helper not changed: tone is not one of its settings (result not written: ENOTDIR)',
  ]);
  const request: Request = { id: newRequestId(), at: 1, action: 'restart', companion: 'helper' };
  expect(await requestJobRun(fake.host, fakeJob('r2', {}, 0, 5), 'sara', request)).toEqual([
    true,
    'restart helper: done',
  ]);
});

test('a request file still being written is left for the next look; one left behind goes', async () => {
  const folder = join(home('sara'), '.agentlab/requests');
  mkdirSync(folder, { recursive: true });
  const fresh = `${newRequestId()}.json.123.0a0b0c0d.tmp`;
  writeFileSync(join(folder, fresh), '{"id"');
  writeFileSync(join(folder, 'old.json.1.00000000.tmp'), '{');
  utimesSync(join(folder, 'old.json.1.00000000.tmp'), 1, 1);
  await intake(fake.host, async () => Promise.resolve());
  expect(readdirSync(folder)).toEqual([fresh]);
});

test('bad names and symlinks are removed and ignored', async () => {
  const folder = join(home('omar'), '.agentlab/requests');
  mkdirSync(folder, { recursive: true });
  symlinkSync('/etc/hostname', join(folder, `${newRequestId()}.json`));
  writeFileSync(join(folder, 'rm~-rf~slash'), '');
  await intake(fake.host, async () => Promise.resolve());
  expect(readdirSync(folder)).toEqual([]);
  expect(fake.calls).toEqual([]);
  expect(existsSync(join(home('omar'), '.agentlab/results'))).toBe(false);
});

type Json = Record<string, unknown>;

describe("channels: the agent's owner's, changed through agentctl", () => {
  const SARA_SLACK = {
    id: 'sara-slack',
    app: 'slack' as const,
    owner: 'sara-example-com',
    label: 'Slack',
    attach: [
      { companion: 'helper', name: 'Helper', default: true, triggers: [], access: [], hooks: null, bare_ids: false },
    ],
  };
  beforeEach(() => {
    fake.cfg = { ...fake.cfg, channels: [SARA_SLACK] };
  });

  test('create, attach, detach, pause, resume, restart and remove are agentctl channel commands', async () => {
    const asks: Record<string, unknown>[] = [
      { action: 'channel-create', channel: 'sara-telegram', app: 'telegram', label: 'Phone' },
      {
        action: 'channel-attach',
        channel: 'sara-slack',
        companion: 'helper',
        name: 'Helper',
        default: true,
        triggers: ['/helper'],
        access: ['U0X'],
      },
      { action: 'channel-detach', channel: 'sara-slack', companion: 'helper' },
      { action: 'channel-pause', channel: 'sara-slack' },
      { action: 'channel-resume', channel: 'sara-slack' },
      { action: 'channel-restart', channel: 'sara-slack' },
      { action: 'channel-remove', channel: 'sara-slack' },
    ];
    for (const r of asks) expect(await ask('sara', r)).toMatchObject({ ok: true });
    expect(agentctlCalls().map((argv) => argv.slice(argv.indexOf('channel')))).toEqual([
      ['channel', 'add', 'sara-telegram', '--app', 'telegram', '--owner', 'sara', '--label', 'Phone'],
      [
        'channel',
        'attach',
        'sara-slack',
        'helper',
        '--name',
        'Helper',
        '--default',
        '--trigger',
        '/helper',
        '--access',
        'U0X',
      ],
      ['channel', 'detach', 'sara-slack', 'helper'],
      ['channel', 'pause', 'sara-slack'],
      ['channel', 'resume', 'sara-slack'],
      ['channel', 'restart', 'sara-slack'],
      ['channel', 'remove', 'sara-slack'],
    ]);
    const results = join(home('sara'), '.agentlab/results');
    const named = readdirSync(results).map(
      (f) => (JSON.parse(readFileSync(join(results, f), 'utf8')) as Json)['channel'],
    );
    expect(new Set(named)).toEqual(new Set(['sara-telegram', 'sara-slack'])); // each result names its channel
  });

  test('a companion with no bot yet gets one before its first channel; one already made is only attached', async () => {
    const attach = { action: 'channel-attach', channel: 'sara-slack', default: true, triggers: [], access: [] };
    expect(await ask('sara', { ...attach, companion: 'qa-bot', name: '' })).toMatchObject({ ok: true });
    expect(await ask('sara', { ...attach, companion: 'scout', name: 'Scout Here' })).toMatchObject({ ok: true });
    expect(await ask('sara', { ...attach, companion: 'helper', name: '' })).toMatchObject({ ok: true });
    expect(agentctlCalls().map((argv) => argv.slice(1))).toEqual([
      ['companion', 'create', 'sara', 'qa-bot', '--display-name', 'Qa Bot'],
      ['channel', 'attach', 'sara-slack', 'qa-bot', '--default'],
      ['companion', 'create', 'sara', 'scout', '--display-name', 'Scout Here'],
      ['channel', 'attach', 'sara-slack', 'scout', '--name', 'Scout Here', '--default'],
      ['channel', 'attach', 'sara-slack', 'helper', '--default'],
    ]);
  });

  test('moving a bot channel to a companion with no bot yet makes its bot first; rename passes the label', async () => {
    expect(await ask('sara', { action: 'channel-move', channel: 'sara-slack', companion: 'qa-bot' })).toMatchObject({
      ok: true,
    });
    expect(await ask('sara', { action: 'channel-move', channel: 'sara-slack', companion: 'helper' })).toMatchObject({
      ok: true,
    });
    expect(await ask('sara', { action: 'channel-rename', channel: 'sara-slack', label: 'Day job' })).toMatchObject({
      ok: true,
    });
    expect(await ask('sara', { action: 'channel-move', channel: 'sara-slack', companion: 'boss-bot' })).toMatchObject({
      ok: false,
      message: 'boss-bot is not one of your companions',
    });
    expect(agentctlCalls().map((argv) => argv.slice(1))).toEqual([
      ['companion', 'create', 'sara', 'qa-bot', '--display-name', 'Qa Bot'],
      ['channel', 'move', 'sara-slack', 'qa-bot'],
      ['channel', 'move', 'sara-slack', 'helper'],
      ['channel', 'rename', 'sara-slack', 'Day job'],
    ]);
  });

  test("a bot that can't be made is the answer, and nothing is attached", async () => {
    agentctlReplies(fake, () => ({ ok: false, error: 'the cluster allows 2 companions per agent', messages: [] }));
    const attach = { action: 'channel-attach', channel: 'sara-slack', default: true, triggers: [], access: [] };
    expect(await ask('sara', { ...attach, companion: 'qa-bot', name: '' })).toMatchObject({
      ok: false,
      message: 'the cluster allows 2 companions per agent',
    });
    expect(agentctlCalls().every((argv) => argv.includes('create'))).toBe(true);
  });

  test("another person's channel, another agent's companion, a taken id and a closed policy are refused, and nothing runs", async () => {
    expect(
      await ask('sara', {
        action: 'channel-attach',
        channel: 'sara-slack',
        companion: 'boss-bot',
        name: '',
        default: true,
        triggers: [],
        access: [],
      }),
    ).toMatchObject({ ok: false, message: 'boss-bot is not one of your companions' });
    expect(await ask('omar', { action: 'channel-pause', channel: 'sara-slack' })).toMatchObject({
      ok: false,
      message: "sara-slack is not one of your owner's channels",
    });
    expect(await ask('sara', { action: 'channel-detach', channel: 'sara-slack', companion: 'boss-bot' })).toMatchObject(
      {
        ok: false,
        message: 'boss-bot is not one of your companions',
      },
    );
    expect(
      await ask('sara', { action: 'channel-create', channel: 'sara-slack', app: 'slack', label: 'Again' }),
    ).toMatchObject({
      ok: false,
      message: 'you have a channel sara-slack already',
    });
    fake.cfg = { ...fake.cfg, companion_policy: { self_service: false, max_per_agent: 0 } };
    expect((await ask('sara', { action: 'channel-pause', channel: 'sara-slack' })).message).toContain(
      'self_service = false',
    );
    expect(jobs).toEqual([]);
    expect(fake.calls).toEqual([]);
  });

  test("a secret is written at intake into the channel's folder, private to the service, and never a job", async () => {
    const value = 'xoxb-channel-secret';
    const result = await ask('sara', { action: 'channel-secret', channel: 'sara-slack', key: 'bot-token.txt', value });
    expect(result).toMatchObject({ ok: true });
    const path = join(fake.host.paths.secrets, 'channels/sara-slack/bot-token.txt');
    expect(readFileSync(path, 'utf8')).toBe(`${value}\n`);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(result)).not.toContain(value);
    expect(readFileSync(join(fake.host.paths.watch, 'events.jsonl'), 'utf8')).not.toContain(value);
    expect(jobs).toEqual([]);
    for (const key of ['telegram-bot-token.txt', 'whatsapp-gowa.env', '../x'])
      expect((await ask('sara', { action: 'channel-secret', channel: 'sara-slack', key, value: 'v' })).ok).toBe(false);
  });
});
