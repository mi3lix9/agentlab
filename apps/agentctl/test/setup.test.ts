// Ported from cli/tests/test_setup.py: setup's answers and run, secrets, Cloudflare discovery, fresh code before setup
// and update, and the tunnel made before the cloudflared step.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import * as cloudflare from '../src/cloudflare.ts';
import * as config from '../src/config.ts';
import * as doctor from '../src/doctor.ts';
import { Checks } from '../src/health.ts';
import * as install from '../src/install.ts';
import * as lock from '../src/lock.ts';
import { main } from '../src/main.ts';
import * as privileges from '../src/privileges.ts';
import * as secret from '../src/secret.ts';
import * as setup from '../src/setup.ts';
import * as update from '../src/update.ts';
import * as util from '../src/util.ts';
import { AGENT_UID, Failed, NEEDS, Needs, OUT, Plan, writeAtomic } from '../src/util.ts';
import { at, quiet, tempDir } from './helpers.ts';

const MACHINE: setup.Facts = { name: 'box', tailnet: '', kvm: false, wsl: false };

function resolve(text: string, data: string): config.Cluster {
  return config.resolve(config.parseToml(text.replace('[cluster]\n', `[cluster]\ndata = "${data}"\n`)));
}

async function failure(fn: () => unknown): Promise<Failed> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof Failed) return error;
    throw error;
  }
  throw new Error('it did not fail');
}

afterEach(() => {
  mock.restore();
  quiet();
});

describe('Answers', () => {
  function ask(
    flags: setup.Flags,
    interactive = false,
    replies: string[] = [],
    machine: setup.Facts = MACHINE,
  ): [setup.Answers, string[]] {
    quiet();
    const asker = new setup.Asker(flags, interactive, () => replies.shift() ?? '');
    return [setup.answers(flags, asker, machine), asker.missing];
  }

  test('people and their agent ids', async () => {
    const people = setup.parsePeople('sara@example.com=2, Omar@Example.com');
    expect(people).toEqual([
      ['sara@example.com', 2],
      ['omar@example.com', 1],
    ]);
    expect(setup.agentIds(people).map(([, i]) => i)).toEqual(['sara', 'sara-2', 'omar']);
    expect(setup.agentIds([['9x@example.com', 1]])[0]?.[1]).toBe('a-9x');
    await failure(() => setup.parsePeople('not-an-email'));
  });

  test('just me needs only an email', () => {
    const [a, missing] = ask({ admin: 'me@example.com' });
    expect(missing).toEqual([]);
    expect([a.reach, a.domain, a.agents.map(([, i]) => i)]).toEqual(['me', 'box', ['main']]);
    const cfg = resolve(setup.tomlText(a), tmpdir());
    expect(cfg.auth.mode).toBe('none');
    expect(cfg.agents[0]?.publish).toEqual({ t3: 7101, accounts: 7102, browser: 7103, terminal: 7104, files: 7105 });
    expect(cfg.hub.publish).toBe(7190);
    expect(config.portsOnly(cfg)).toBe(true);
  });

  test('just me on a tailnet uses its name', () => {
    const [a] = ask({ admin: 'me@example.com', agents: 'work, personal' }, false, [], {
      ...MACHINE,
      tailnet: 'box.tail1234.ts.net',
    });
    const cfg = resolve(setup.tomlText(a), tmpdir());
    expect([cfg.auth.mode, cfg.domain]).toEqual(['tailscale', 'box']);
    expect(cfg.agents.map((x) => x.publish['t3'])).toEqual([7101, 7111]);
  });

  test('shared setups say what is missing', () => {
    expect(ask({ reach: 'cloudflare' })[1]).toEqual(['--admin', '--domain', '--people']);
  });

  test('Cloudflare answers make a valid config', () => {
    const [a, missing] = ask({
      reach: 'cloudflare',
      admin: 'boss@example.com',
      domain: 'agents.example.com',
      people: 'boss@example.com, sara@example.com=2',
      allow_domains: 'example.com',
    });
    expect(missing).toEqual([]);
    const cfg = resolve(setup.tomlText(a), tmpdir());
    expect(cfg.auth.mode).toBe('cloudflare-access');
    expect(cfg.hub_domain).toBe('agents-hub.example.com');
    expect(cfg.storage.mode).toBe('per-person');
    expect(cfg.agents.map((x) => x.id)).toEqual(['boss', 'sara', 'sara-2']);
    expect(cfg.auth.allow_domains).toEqual(['example.com']);
    expect(cfg.deploy).toBe('compose');
  });

  test('tinyauth and tailnet configs are valid', () => {
    let [a] = ask({ reach: 'tinyauth', admin: 'b@example.com', domain: 'agents.example.com' });
    expect(resolve(setup.tomlText(a), tmpdir()).tinyauth.domain).toBe('agents-auth.example.com');
    [a] = ask({ reach: 'tailnet', admin: 'b@example.com', people: 'b@example.com, c@example.com' }, false, [], {
      ...MACHINE,
      tailnet: 'box.tail1234.ts.net',
    });
    const cfg = resolve(setup.tomlText(a), tmpdir());
    expect([cfg.domain, cfg.auth.mode]).toEqual(['box.tail1234.ts.net', 'tailscale']);
  });

  test('questions at a terminal', () => {
    const replies = [
      '3',
      'boss@example.com',
      'agents.example.com',
      '',
      '',
      '',
      'boss@example.com=1, sara@example.com',
      '',
    ];
    const [a, missing] = ask({}, true, replies);
    expect(missing).toEqual([]);
    expect([a.reach, a.domain, a.hub_domain]).toEqual(['cloudflare', 'agents.example.com', 'agents-hub.example.com']);
    expect(a.agents.map(([, i]) => i)).toEqual(['boss', 'sara']);
    expect(a.network).toBe('private');
  });

  test('a bad reply is asked again', () => {
    expect(ask({}, true, ['1', 'nope', 'me@example.com', '', ''])[0].admin).toBe('me@example.com');
  });

  test('Android only where KVM is', () => {
    expect(ask({ admin: 'me@example.com' }, false, [], { ...MACHINE, kvm: true })[0].android).toBe(true);
    expect(ask({ admin: 'me@example.com' })[0].android).toBe(false);
    expect(ask({ admin: 'me@example.com' }, false, [], { ...MACHINE, wsl: true })[0].isolation).toBe('unconfined');
  });
});

describe('Run', () => {
  let tmp: string;
  let done: () => void;
  let path: string;
  let ran: string[];
  let steps: setup.Steps;

  beforeEach(() => {
    [tmp, done] = tempDir();
    path = `${tmp}/cluster.toml`;
    ran = [];
    steps = {
      init: () => ran.push('init'),
      install: () => ran.push('install'),
      cloudflare: () => ran.push('cloudflare'),
      apply: () => ran.push('apply'),
    };
    const real = setup.tomlText;
    spyOn(setup, 'tomlText').mockImplementation((a) => real(a).replace('[cluster]\n', `[cluster]\ndata = "${tmp}"\n`));
  });
  afterEach(() => {
    done();
  });

  function runSetup(flags: setup.Flags, interactive = false, replies: string[] = []): Promise<setup.SetupResult> {
    quiet();
    return setup.setup(path, flags, {
      ask: () => replies.shift() ?? '',
      interactive,
      steps,
      facts: () => MACHINE,
    });
  }

  test('just me runs everything in order', async () => {
    const result = await runSetup({ admin: 'me@example.com' });
    expect(ran).toEqual(['init', 'install', 'apply']);
    expect(result.open?.hub).toBe('http://box:7190');
    expect(statSync(path).mode & 0o077).toBe(0o040);
  });

  test('Cloudflare stops for the token, then carries on', async () => {
    const flags = { reach: 'cloudflare', admin: 'b@example.com', domain: 'agents.example.com' };
    const e = await failure(() => runSetup(flags));
    expect(e).toBeInstanceOf(Needs);
    expect(e.message).toContain('agentctl secret set cloudflare-api');
    expect(ran).toEqual(['init']);
    mkdirSync(`${tmp}/secrets`, { recursive: true });
    writeFileSync(`${tmp}/secrets/cloudflare-api.token`, 't');
    ran.length = 0;
    await runSetup({});
    expect(ran).toEqual(['init', 'install', 'cloudflare', 'apply']);
  });

  test('missing answers without a terminal', async () => {
    const e = await failure(() => runSetup({ reach: 'tailnet' }));
    expect(e).toBeInstanceOf(Needs);
    expect(e.message).toContain('--admin');
    expect(existsSync(path)).toBe(false);
  });

  test('an existing config is replaced only with --yes', async () => {
    await runSetup({ admin: 'me@example.com' });
    const first = readFileSync(path, 'utf8');
    const e = await failure(() => runSetup({ admin: 'me@example.com', agents: 'work, play' }));
    expect(e).toBeInstanceOf(Needs);
    expect(e.message).toContain('--yes');
    await runSetup({ admin: 'me@example.com', agents: 'work, play', yes: true });
    expect(readFileSync(`${path}.before-setup`, 'utf8')).toBe(first);
    expect(readFileSync(path, 'utf8')).toContain('id = "play"');
  });

  test('rerunning with the same answers changes nothing', async () => {
    await runSetup({ admin: 'me@example.com' });
    const mtime = statSync(path).mtimeMs;
    await runSetup({ admin: 'me@example.com' });
    expect(statSync(path).mtimeMs).toBe(mtime);
  });

  test('a step that needs a person waits at a terminal', async () => {
    let tries = 0;
    steps.install = () => {
      tries++;
      if (tries === 1) throw new Needs('open https://login.tailscale.com/a/x to sign in');
      ran.push('install');
    };
    await runSetup({ admin: 'me@example.com' }, true, ['', '', '', '', '']);
    expect(tries).toBe(2);
    expect(ran).toContain('apply');
  });

  test('config only', async () => {
    await runSetup({ admin: 'me@example.com', config_only: true });
    expect(ran).toEqual([]);
    expect(existsSync(path)).toBe(true);
  });
});

describe('Secrets', () => {
  let tmp: string;
  let done: () => void;
  let cfg: config.Cluster;

  beforeEach(() => {
    [tmp, done] = tempDir();
    cfg = config.resolve(
      config.parseToml(`[cluster]
name = "t"
domain = "agents.example.com"
hub_domain = "agents-hub.example.com"
data = "${tmp}"
[auth]
admins = ["b@example.com"]
[[agents]]
id = "b"
owner = "b@example.com"
[[companions]]
name = "helper"
agent = "b"
[[companions]]
name = "tg"
agent = "b"
apps = ["telegram"]
[[companions]]
name = "dc"
agent = "b"
apps = ["discord"]
[[companions]]
name = "both"
agent = "b"
apps = ["slack", "telegram"]
`),
    );
    spyOn(util, 'needRoot').mockImplementation(() => undefined);
  });
  afterEach(() => {
    done();
  });

  function put(name: string, value: string): { name: string; path: string } {
    quiet();
    spyOn(secret.input, 'isatty').mockReturnValue(false);
    spyOn(secret.input, 'stdin').mockReturnValue(value);
    return secret.setSecret(cfg, name);
  }

  test('saved root-only where agentlab reads it', () => {
    const result = put('cloudflare-api', 'value-42\n');
    expect(result.path).toBe(`${tmp}/secrets/cloudflare-api.token`);
    expect(readFileSync(result.path, 'utf8')).toBe('value-42\n');
    expect(statSync(result.path).mode & 0o7777).toBe(0o600);
    expect(OUT.messages.join('')).not.toContain('value-42');
  });

  test('companion secrets and unknown names', async () => {
    expect(put('companion/helper/bot-token.txt', 'xoxb-example').path).toBe(
      `${tmp}/secrets/companions/helper/bot-token.txt`,
    );
    expect((await failure(() => put('companion/helper/password.txt', 'x'))).message).toContain(
      'not a secret of this slack companion',
    );
    put('companion/helper/app-token.txt', 'xapp-example');
    // Telegram's carry its name, and it has no Socket Mode app token and no owner's user token
    put('companion/tg/telegram-bot-token.txt', '123456:ABC-example');
    expect((await failure(() => put('companion/tg/app-token.txt', 'x'))).message).toContain(
      'not a secret of this telegram companion',
    );
    expect(new Set(secret.listing(cfg).map((r) => r.name))).not.toContain('companion/tg/user-token.txt');
    // Discord's: its own two, no Slack tokens
    put('companion/dc/discord-bot-token.txt', 'MTA.example');
    put('companion/dc/discord-owner.txt', '123456789012345678');
    expect((await failure(() => put('companion/dc/bot-token.txt', 'x'))).message).toContain(
      'not a secret of this discord companion',
    );
    // on both apps: both apps' secrets, in its own folder
    put('companion/both/telegram-owner.txt', '1001');
    put('companion/both/user-token.txt', 'xoxp-example');
    expect(new Set(secret.listing(cfg).map((r) => r.name))).toContain('companion/both/work-tools.md');
    expect((await failure(() => put('companion/other/bot-token.txt', 'x'))).message).toContain("no companion 'other'");
    expect((await failure(() => put('github', 'x'))).message).toContain('unknown secret');
    expect((await failure(() => put('coolify', '\n'))).message).toContain('no value');
  });

  test('a secret is never readable by others', () => {
    // the file is created 0600 by an atomic write, so it never exists with a wider mode, not even while written
    const saved = put('companion/helper/bot-token.txt', 'xoxb-example').path;
    const made = `${tmp}/secrets/tinyauth-session`;
    writeAtomic(made, 'abc', 0o600, { uid: AGENT_UID, gid: AGENT_UID });
    for (const p of [saved, made]) {
      const st = statSync(p);
      expect(st.mode & 0o7777).toBe(0o600);
      if (process.getuid?.() === 0) expect([st.uid, st.gid]).toEqual([AGENT_UID, AGENT_UID]);
    }
    expect(readdirSync(dirname(made)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  test('the listing says what is saved', () => {
    put('coolify', 'c');
    const rows = Object.fromEntries(secret.listing(cfg).map((r) => [r.name, r.set]));
    expect(rows['coolify']).toBe(true);
    expect(rows['cloudflare-api']).toBe(false);
  });

  test('the auto-reply key is a secret agentctl can set', () => {
    expect(secret.known(cfg).get('auto-reply')?.[1]).toBe(cfg.auto_reply.key_file);
    expect(secret.known(cfg).has('jev')).toBe(false);
  });

  test('doctor warns about a missing auto-reply key, naming the key of the provider', () => {
    const run = (auto_reply: Partial<config.Cluster['auto_reply']>): Checks => {
      const checks = new Checks();
      doctor.autoReplyCheck({ ...cfg, auto_reply: { ...cfg.auto_reply, ...auto_reply } }, checks);
      return checks;
    };
    expect(cfg.companions.length).toBeGreaterThan(0);
    expect(run({ apps: [] }).items).toEqual([]); // auto-reply is off everywhere
    const missing = { apps: ['slack' as const], key_file: `${tmp}/none.key` };
    const first = run(missing).items[0];
    expect([first?.id, first?.ok]).toEqual(['auto-reply-key', false]);
    expect(first?.message).toContain('TypeSafe');
    expect(first?.fix).toContain('agentctl secret set auto-reply');
    for (const [provider, whose] of [
      ['openrouter', 'OpenRouter'],
      ['openai', 'OpenAI'],
      ['gemini', 'Google Gemini'],
    ] as const) {
      expect(run({ ...missing, provider }).items[0]?.message).toContain(whose);
    }
    const key = `${tmp}/present.key`; // outside the 0700 secrets folder, so a non-root run can look
    writeFileSync(key, 'k');
    expect(run({ ...missing, key_file: key }).items[0]?.ok).toBe(true);
    // ollaya has no key, but its default address is the container itself
    const local = run({ ...missing, provider: 'ollaya' }).items;
    expect(local.map((i) => [i.id, i.ok])).toEqual([['auto-reply-url', false]]);
    expect(run({ ...missing, provider: 'ollaya', base_url: 'http://host.docker.internal:11435' }).items).toEqual([]);
  });
});

// A Cloudflare account as discovery reads it.
class FakeAccount extends cloudflare.Api {
  readonly calls: [string, string][] = [];
  readonly idps: Record<string, unknown>[];
  readonly orgStatus: number; // HTTP status the organization read fails with (0: it works)

  constructor(idps: Record<string, unknown>[] = [{ id: 'o1', name: 'One-time PIN' }], orgStatus = 0) {
    super('token');
    this.idps = idps;
    this.orgStatus = orgStatus;
  }

  override call(method: cloudflare.Method, path: string): Promise<unknown> {
    this.calls.push([method, path]);
    if (path.endsWith('/access/organizations') && this.orgStatus) {
      return Promise.reject(new cloudflare.ApiError(`Cloudflare GET ${path}: HTTP ${this.orgStatus}`, this.orgStatus));
    }
    if (path === '/zones?name=example.com') {
      return Promise.resolve([{ id: 'z1', name: 'example.com', account: { id: 'acc1' } }]);
    }
    if (path.startsWith('/zones?name=')) return Promise.resolve([]);
    if (path === '/accounts') return Promise.resolve([{ id: 'acc1' }]);
    if (path.endsWith('/access/organizations')) return Promise.resolve({ auth_domain: 'acme.cloudflareaccess.com' });
    if (path.endsWith('/identity_providers')) return Promise.resolve(this.idps);
    return Promise.reject(new Error(`unexpected ${method} ${path}`));
  }
}

describe('Discover', () => {
  function cfg(extra = ''): config.Cluster {
    return config.resolve(
      config.parseToml(`[cluster]
name = "t"
domain = "agents.example.com"
hub_domain = "agents-hub.example.com"
data = "${tmpdir()}"
[auth]
admins = ["b@example.com"]
${extra}
[[agents]]
id = "b"
owner = "b@example.com"
`),
    );
  }

  test('only the token is needed', async () => {
    const c = cfg();
    await cloudflare.discover(c, new FakeAccount());
    expect([c.cloudflare.zone, c.cloudflare.account_id]).toEqual(['example.com', 'acc1']);
    expect(c.auth.cloudflare.team).toBe('acme');
  });

  test("a token that can't read the organization asks for the permission or the team", async () => {
    const e = await failure(() => cloudflare.discover(cfg(), new FakeAccount(undefined, 403)));
    expect(e.message).toContain('Access: Organizations → Edit');
    expect(e.message).toContain('[auth.cloudflare] team');
    expect(e.code).toBe(NEEDS);
  });

  test('other organization errors stay errors', async () => {
    const e = await failure(() => cloudflare.discover(cfg(), new FakeAccount(undefined, 500)));
    expect(e).toBeInstanceOf(cloudflare.ApiError);
    expect((e as cloudflare.ApiError).status).toBe(500);
  });

  test('a set team never reads the organization', async () => {
    const c = cfg('[auth.cloudflare]\nteam = "acme"');
    const api = new FakeAccount(undefined, 403);
    await cloudflare.discover(c, api);
    expect(api.calls.some(([, p]) => p.endsWith('/access/organizations'))).toBe(false);
    expect(c.cloudflare.zone).toBe('example.com');
  });

  test('explicit keys win', async () => {
    const c = cfg('[auth.cloudflare]\nteam = "other"\n[cloudflare]\naccount_id = "acc9"\nzone = "example.com"');
    const api = new FakeAccount();
    await cloudflare.discover(c, api);
    expect([c.cloudflare.account_id, c.auth.cloudflare.team]).toEqual(['acc9', 'other']);
    expect(api.calls).toEqual([]);
  });

  test('one login method is used straight away', () => {
    const c = cfg();
    expect(cloudflare.loginMethods(c, [{ id: 'g1', name: 'Google' }])).toEqual(['g1']);
    expect(cloudflare.loginMethods(c, [{ id: 'g1' }, { id: 'o1' }])).toEqual([]);
  });

  test('setup writes what it found into the config', async () => {
    const [tmp, done] = tempDir();
    try {
      const path = `${tmp}/cluster.toml`;
      writeFileSync(path, '[cluster]\nname = "t"\n\n[auth]\nadmins = ["b@example.com"]   # me\n');
      const c = cfg();
      await cloudflare.discover(c, new FakeAccount());
      quiet();
      const s = new cloudflare.Setup(c, new FakeAccount(), new Plan(false));
      await s.remember(path, [
        ['cloudflare', 'zone', 'example.com'],
        ['auth.cloudflare', 'team', 'acme'],
      ]);
      const written = config.parseToml(readFileSync(path, 'utf8')) as Record<string, Record<string, unknown>>;
      expect(written['cloudflare']?.['zone']).toBe('example.com');
      expect(at(written, 'auth', 'cloudflare', 'team')).toBe('acme');
    } finally {
      done();
    }
  });
});

describe('FreshCode', () => {
  async function runSetup(
    extra: string[] = [],
    pull: [string, string] | Failed = ['aaa', 'aaa'],
  ): Promise<{ pulled: unknown[]; reran: unknown[]; ran: number }> {
    const pulled: unknown[] = [];
    const reran: unknown[] = [];
    let ran = 0;
    spyOn(update, 'pull').mockImplementation((branch) => {
      pulled.push(branch);
      if (pull instanceof Failed) throw pull;
      return pull;
    });
    spyOn(update, 'rerun').mockImplementation(((argv: string[]) => {
      reran.push(argv);
    }) as unknown as typeof update.rerun);
    spyOn(privileges, 'elevate').mockImplementation(() => undefined);
    spyOn(lock, 'openLock').mockReturnValue(undefined); // never the host's real change lock
    spyOn(setup, 'setup').mockImplementation(() => {
      ran++;
      return Promise.resolve({ config: '' });
    });
    spyOn(process.stdout, 'write').mockImplementation(() => true);
    spyOn(process.stderr, 'write').mockImplementation(() => true);
    await main(['--json', 'setup', '--reach', 'me', ...extra]);
    return { pulled, reran, ran };
  }

  test('new code reruns setup on it', async () => {
    const { pulled, reran } = await runSetup([], ['aaa', 'bbb']);
    expect(pulled).toEqual(['main']);
    expect(reran).toHaveLength(1);
  });

  test('current code just continues', async () => {
    const { reran, ran } = await runSetup();
    expect(reran).toEqual([]);
    expect(ran).toBe(1);
  });

  test('a pull that cannot happen is only a note', async () => {
    const { reran, ran } = await runSetup([], new Failed('/opt/agentlab has local changes'));
    expect(reran).toEqual([]);
    expect(ran).toBe(1);
  });

  test('--no-pull and the rerun skip it', async () => {
    for (const flag of ['--no-pull', '--pulled']) {
      mock.restore();
      const { pulled, ran } = await runSetup([flag]);
      expect(pulled).toEqual([]);
      expect(ran).toBe(1);
    }
  });
});

describe('UpdateFirstPulls', () => {
  test('a config only newer code understands pulls that code first', async () => {
    class Rerun extends Error {}
    spyOn(config, 'load').mockImplementation(() => {
      throw new Failed('cluster.toml has problems');
    });
    const pulled = spyOn(update, 'pull').mockReturnValue(['aaa', 'bbb']);
    const rerun = spyOn(update, 'rerun').mockImplementation(() => {
      throw new Rerun();
    });
    spyOn(privileges, 'elevate').mockImplementation(() => undefined);
    spyOn(lock, 'openLock').mockReturnValue(undefined); // never the host's real change lock
    spyOn(process.stdout, 'write').mockImplementation(() => true);
    let error: unknown;
    try {
      await main(['--json', 'update']);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Rerun);
    expect(pulled).toHaveBeenCalledWith('main');
    expect(rerun).toHaveBeenCalledTimes(1);
  });
});

describe('TunnelFirst', () => {
  let tmp: string;
  let done: () => void;
  let apiToken: string;
  let env: Record<string, string>;
  let cfg: config.Cluster;

  beforeEach(() => {
    [tmp, done] = tempDir();
    apiToken = `${tmp}/cloudflare-api.token`;
    env = { AGENTLAB_TUNNEL_TOKEN: `${tmp}/cloudflare-tunnel.token` };
    cfg = resolve(
      '[cluster]\nname = "t"\ndomain = "agents.example.com"\nhub_domain = "agents-hub.example.com"\n[auth]\nadmins = ["b@example.com"]\n[[agents]]\nid = "b"\nowner = "b@example.com"\n',
      tmp,
    );
    cfg.auth.ingress = 'cloudflared';
    cfg.cloudflare.api_token_file = apiToken;
  });
  afterEach(() => {
    done();
  });

  async function runIt(): Promise<number> {
    quiet();
    const cf = spyOn(cloudflare, 'setup').mockResolvedValue(undefined);
    await install.tunnelFirst(cfg, env, '/etc/agentlab/cluster.toml');
    const n = cf.mock.calls.length;
    cf.mockRestore();
    return n;
  }

  test('creates the tunnel when the API token is saved', async () => {
    writeFileSync(apiToken, '');
    expect(await runIt()).toBe(1);
  });

  test('leaves it to the step without an API token', async () => {
    expect(await runIt()).toBe(0);
  });

  test('nothing to do when the tunnel exists or another way in', async () => {
    writeFileSync(apiToken, '');
    writeFileSync(env['AGENTLAB_TUNNEL_TOKEN'] ?? '', '');
    expect(await runIt()).toBe(0);
    unlinkSync(env['AGENTLAB_TUNNEL_TOKEN'] ?? '');
    cfg.auth.ingress = 'tailscale';
    expect(await runIt()).toBe(0);
  });
});
