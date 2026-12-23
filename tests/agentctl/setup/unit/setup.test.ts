// Ported from cli/tests/test_setup.py: setup's answers and run, secrets, Cloudflare discovery, fresh code before setup
// and update, and the tunnel made before the cloudflared step.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { Effect, Layer } from 'effect';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import { ApiError } from '#agentctl/src/features/network/errors.ts';
import type { CloudflareApi } from '#agentctl/src/features/network/utils/cloud.ts';
import { obj, objs } from '#agentctl/src/features/network/utils/json.ts';
import { loginMethods } from '#agentctl/src/features/network/utils/reauth.ts';
import type { Method } from '#agentctl/src/features/network/utils/types.ts';
import * as config from '#tests/agentctl/support/config.ts';
import { main } from '#agentctl/src/main.ts';
import type { Apply } from '#agentctl/src/features/apply/command.ts';
import type { NetworkSetup } from '#agentctl/src/features/network/index.ts';
import { SUDO_LIMITED } from '#agentctl/src/features/privileges/index.ts';
import { SecretsService } from '#agentctl/src/features/secrets/index.ts';
import { UpdatesCommand } from '#agentctl/src/features/updates/command.ts';
import { SetupAskService } from '#agentctl/src/features/setup/ask.service.ts';
import { SetupCommand, type SetupRun } from '#agentctl/src/features/setup/command.ts';
import { SetupConfigService } from '#agentctl/src/features/setup/config.service.ts';
import type { SetupInit } from '#agentctl/src/features/setup/init.service.ts';
import type { SetupInstall } from '#agentctl/src/features/setup/install.service.ts';
import type { SetupReadiness } from '#agentctl/src/features/setup/readiness.service.ts';
import { agentIds, parsePeople } from '#agentctl/src/features/setup/utils/people.ts';
import type { Answers, Facts, Flags, SetupResult, SetupSteps } from '#agentctl/src/features/setup/utils/setup.ts';
import * as toml from '#agentctl/src/features/setup/utils/toml.ts';
import { AGENT_UID, Failed, NEEDS, Needs, OUT, Plan, type Json } from '#agentctl/src/core/util.ts';
import { doctorWith } from '#tests/agentctl/support/doctor-with.ts';
import { at, quiet, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeLock, utilWith } from '#tests/agentctl/support/layers.ts';
import { networkWith, run } from '#tests/agentctl/support/network.ts';
import { setupWith } from '#tests/agentctl/support/setup.ts';

const MACHINE: Facts = { name: 'box', tailnet: '', netbird: { fqdn: '', address: '' }, kvm: false, wsl: false };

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

// What an Effect fails with.
const failing = <A, E extends Error>(effect: Effect.Effect<A, E>): Promise<E> => Effect.runPromise(Effect.flip(effect));

// The setup services over the real host files (a test's folder) and the real secrets code, on a host with no Tailscale.
const base = utilWith();
const asking = SetupAskService.make(base);
const probe = doctorWith({ probe: { tailscaleCli: Effect.succeed(null), isWsl: Effect.succeed(false) } }).probe;
const nothingTyped = { isatty: Effect.succeed(false), stdin: Effect.succeed(''), prompt: () => Effect.succeed('') };
const settings = SetupConfigService.make(base, probe, SecretsService.make(base, nothingTyped));

afterEach(() => {
  mock.restore();
  quiet();
});

describe('Answers', () => {
  async function ask(
    flags: Flags,
    interactive = false,
    replies: string[] = [],
    machine: Facts = MACHINE,
  ): Promise<[Answers, string[]]> {
    quiet();
    const asker = asking.asker(flags, interactive, () => Effect.succeed(replies.shift() ?? ''));
    const got = await Effect.runPromise(asking.answers(flags, asker, machine));
    return [got, asker.missing];
  }

  test('people and their agent ids', async () => {
    const people = parsePeople('sara@example.com=2, Omar@Example.com');
    expect(people).toEqual([
      ['sara@example.com', 2],
      ['omar@example.com', 1],
    ]);
    expect(agentIds(people).map(([, i]) => i)).toEqual(['sara', 'sara-2', 'omar']);
    expect(agentIds([['9x@example.com', 1]])[0]?.[1]).toBe('a-9x');
    await failure(() => parsePeople('not-an-email'));
  });

  test('just me needs only an email', async () => {
    const [a, missing] = await ask({ admin: 'me@example.com' });
    expect(missing).toEqual([]);
    expect([a.reach, a.domain, a.agents.map(([, i]) => i)]).toEqual(['me', 'box', ['main']]);
    const cfg = resolve(toml.tomlText(a), tmpdir());
    expect(cfg.auth.mode).toBe('none');
    expect(cfg.agents[0]?.publish).toEqual({ t3: 7101, accounts: 7102, browser: 7103, terminal: 7104, files: 7105 });
    expect(cfg.hub.publish).toBe(7190);
    expect(config.portsOnly(cfg)).toBe(true);
  });

  test('just me on a tailnet uses its name', async () => {
    const [a] = await ask({ admin: 'me@example.com', agents: 'work, personal' }, false, [], {
      ...MACHINE,
      tailnet: 'box.tail1234.ts.net',
    });
    const cfg = resolve(toml.tomlText(a), tmpdir());
    expect([cfg.auth.mode, cfg.domain]).toEqual(['tailscale', 'box']);
    expect(cfg.agents.map((x) => x.publish['t3'])).toEqual([7101, 7111]);
  });

  test('shared setups say what is missing', async () => {
    expect((await ask({ reach: 'cloudflare' }))[1]).toEqual(['--admin', '--domain', '--people']);
  });

  test('Cloudflare answers make a valid config', async () => {
    const [a, missing] = await ask({
      reach: 'cloudflare',
      admin: 'boss@example.com',
      domain: 'agents.example.com',
      people: 'boss@example.com, sara@example.com=2',
      allow_domains: 'example.com',
    });
    expect(missing).toEqual([]);
    const cfg = resolve(toml.tomlText(a), tmpdir());
    expect(cfg.auth.mode).toBe('cloudflare-access');
    expect(cfg.hub_domain).toBe('agents-hub.example.com');
    expect(cfg.storage.mode).toBe('per-person');
    expect(cfg.agents.map((x) => x.id)).toEqual(['boss', 'sara', 'sara-2']);
    expect(cfg.auth.allow_domains).toEqual(['example.com']);
    expect(cfg.deploy).toBe('compose');
  });

  test('tinyauth and tailnet configs are valid', async () => {
    let [a] = await ask({ reach: 'tinyauth', admin: 'b@example.com', domain: 'agents.example.com' });
    expect(resolve(toml.tomlText(a), tmpdir()).tinyauth.domain).toBe('agents-auth.example.com');
    [a] = await ask({ reach: 'tailnet', admin: 'b@example.com', people: 'b@example.com, c@example.com' }, false, [], {
      ...MACHINE,
      tailnet: 'box.tail1234.ts.net',
    });
    const cfg = resolve(toml.tomlText(a), tmpdir());
    expect([cfg.domain, cfg.auth.mode]).toEqual(['box.tail1234.ts.net', 'tailscale']);
  });

  test('NetBird: asks for the address and the group, finds this machine’s own, and the TOML resolves', async () => {
    const found: Facts = { ...MACHINE, netbird: { fqdn: 'box.netbird.cloud', address: '100.64.1.5' } };
    const [a, missing] = await ask(
      {
        reach: 'netbird',
        admin: 'b@example.com',
        people: 'b@example.com, c@example.com',
        netbird_users_group: 'agentlab-users',
      },
      false,
      [],
      found,
    );
    expect(missing).toEqual([]);
    const text = toml.tomlText(a);
    expect(text).toContain('[auth.netbird]');
    expect(text).toContain('users_group = "agentlab-users"');
    expect(text).not.toContain('management_url'); // the cloud's address is the default
    expect(text.toLowerCase()).not.toContain('token');
    const cfg = resolve(text, tmpdir());
    expect([cfg.domain, cfg.hub_domain, cfg.auth.mode, cfg.auth.ingress]).toEqual([
      'box.netbird.cloud',
      'box.netbird.cloud',
      'netbird',
      'netbird',
    ]);
    expect(cfg.auth.netbird.address).toBe('100.64.1.5');
    expect(cfg.agents.map((x) => x.owner)).toEqual(['b@example.com', 'c@example.com']);
    const [own] = await ask(
      { reach: 'netbird', admin: 'b@example.com', people: 'b@example.com', netbird_url: 'https://nb.example.com/api' },
      false,
      [],
      found,
    );
    expect(toml.tomlText(own)).toContain('management_url = "https://nb.example.com/api"');
  });

  test('NetBird: nothing found on the machine means it asks for the name and the address', async () => {
    const [, missing] = await ask({ reach: 'netbird', admin: 'b@example.com', people: 'b@example.com' });
    expect(missing).toEqual(['--domain', '--netbird-address']);
    await failure(() =>
      ask({ reach: 'netbird', admin: 'b@example.com', people: 'b@example.com', netbird_address: 'a.b' }),
    );
  });

  test('questions at a terminal', async () => {
    const replies = [
      '4',
      'boss@example.com',
      'agents.example.com',
      '',
      '',
      '',
      'boss@example.com=1, sara@example.com',
      '',
    ];
    const [a, missing] = await ask({}, true, replies);
    expect(missing).toEqual([]);
    expect([a.reach, a.domain, a.hub_domain]).toEqual(['cloudflare', 'agents.example.com', 'agents-hub.example.com']);
    expect(a.agents.map(([, i]) => i)).toEqual(['boss', 'sara']);
    expect(a.network).toBe('private');
  });

  test('a bad reply is asked again', async () => {
    expect((await ask({}, true, ['1', 'nope', 'me@example.com', '', '']))[0].admin).toBe('me@example.com');
  });

  test('iOS is off unless asked, by flag, and lands in cluster.toml', async () => {
    const admin = { admin: 'me@example.com' };
    expect((await ask(admin))[0].ios).toBe(false);
    expect((await ask({ ...admin, ios: true }))[0].ios).toBe(true);
    const cfg = (a: Answers) => resolve(toml.tomlText(a), tmpdir());
    expect(cfg((await ask(admin))[0]).ios.enabled).toBe(false);
    expect(cfg((await ask({ ...admin, ios: true }))[0]).ios).toEqual({
      enabled: true,
      runtime: 'ios-27.2-24B8117-arm64',
    });
  });

  test('Android only where KVM is', async () => {
    expect((await ask({ admin: 'me@example.com' }, false, [], { ...MACHINE, kvm: true }))[0].android).toBe(true);
    expect((await ask({ admin: 'me@example.com' }))[0].android).toBe(false);
    expect((await ask({ admin: 'me@example.com' }, false, [], { ...MACHINE, wsl: true }))[0].isolation).toBe(
      'unconfined',
    );
  });
});

describe('Run', () => {
  let tmp: string;
  let done: () => void;
  let path: string;
  let ran: string[];
  let steps: SetupSteps;

  beforeEach(() => {
    [tmp, done] = tempDir();
    path = `${tmp}/cluster.toml`;
    ran = [];
    const did = (step: string): Effect.Effect<void> =>
      Effect.sync(() => {
        ran.push(step);
      });
    steps = {
      check: () => did('check'),
      init: () => did('init'),
      install: () => did('install'),
      cloudflare: () => did('cloudflare'),
      apply: () => did('apply'),
    };
    const real = toml.tomlText;
    spyOn(toml, 'tomlText').mockImplementation((a) => real(a).replace('[cluster]\n', `[cluster]\ndata = "${tmp}"\n`));
  });
  afterEach(() => {
    done();
  });

  // setup over the real config and files, with its steps (init, install, Cloudflare, apply) the test's
  const command = SetupCommand.make(
    base,
    config.Config.make(base),
    asking,
    settings,
    {} as SetupInit,
    {} as SetupInstall,
    {} as Apply,
    {} as NetworkSetup,
    {} as SetupReadiness,
  );

  function setupOf(flags: Flags, interactive = false, replies: string[] = []): ReturnType<typeof command.setup> {
    quiet();
    return command.setup(path, flags, {
      ask: () => Effect.succeed(replies.shift() ?? ''),
      interactive,
      steps,
      facts: () => MACHINE,
    });
  }

  const runSetup = (flags: Flags, interactive = false, replies: string[] = []): Promise<SetupResult> =>
    Effect.runPromise(setupOf(flags, interactive, replies));

  test('just me runs everything in order', async () => {
    const result = await runSetup({ admin: 'me@example.com' });
    expect(ran).toEqual(['check', 'init', 'install', 'apply']);
    expect(result.open?.hub).toBe('http://box:7190');
    expect(statSync(path).mode & 0o077).toBe(0o040);
  });

  test('the machine is checked before anything changes: a problem stops setup with the config kept, a rerun carries on', async () => {
    let broken = true;
    steps.check = () =>
      Effect.suspend(() => {
        ran.push('check');
        return broken ? Effect.fail(new Needs('1 problem no setup step can fix')) : Effect.void;
      });
    const e = await failing(setupOf({ admin: 'me@example.com' }));
    expect(e).toBeInstanceOf(Needs);
    expect(ran).toEqual(['check']); // not init, not install
    expect(existsSync(path)).toBe(true); // the answers are kept, so the rerun asks nothing again
    broken = false;
    ran.length = 0;
    await runSetup({});
    expect(ran).toEqual(['check', 'init', 'install', 'apply']);
  });

  test('at a terminal a failed check waits for the fix and checks again', async () => {
    let tries = 0;
    steps.check = () =>
      Effect.suspend(() => {
        tries++;
        return tries === 1 ? Effect.fail(new Needs('allow outbound 443')) : Effect.void;
      });
    await runSetup({ admin: 'me@example.com' }, true, ['', '', '', '', '']);
    expect(tries).toBe(2);
    expect(ran).toEqual(['init', 'install', 'apply']);
  });

  test('Cloudflare stops for the token, then carries on', async () => {
    const flags = { reach: 'cloudflare', admin: 'b@example.com', domain: 'agents.example.com' };
    const e = await failing(setupOf(flags));
    expect(e).toBeInstanceOf(Needs);
    expect(e.message).toContain('agentctl secret set cloudflare-api');
    expect(ran).toEqual(['check', 'init']);
    mkdirSync(`${tmp}/secrets`, { recursive: true });
    writeFileSync(`${tmp}/secrets/cloudflare-api.token`, 't');
    ran.length = 0;
    await runSetup({});
    expect(ran).toEqual(['check', 'init', 'install', 'cloudflare', 'apply']);
  });

  test('missing answers without a terminal', async () => {
    const e = await failing(setupOf({ reach: 'tailnet' }));
    expect(e).toBeInstanceOf(Needs);
    expect(e.message).toContain('--admin');
    expect(existsSync(path)).toBe(false);
  });

  test('an existing config is replaced only with --yes', async () => {
    await runSetup({ admin: 'me@example.com' });
    const first = readFileSync(path, 'utf8');
    const e = await failing(setupOf({ admin: 'me@example.com', agents: 'work, play' }));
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
    steps.install = () =>
      Effect.suspend(() => {
        tries++;
        if (tries === 1) return Effect.fail(new Needs('open https://login.tailscale.com/a/x to sign in'));
        ran.push('install');
        return Effect.void;
      });
    await runSetup({ admin: 'me@example.com' }, true, ['', '', '', '', '']);
    expect(tries).toBe(2);
    expect(ran).toContain('apply');
  });

  test('config only', async () => {
    await runSetup({ admin: 'me@example.com', config_only: true });
    expect(ran).toEqual([]);
    expect(existsSync(path)).toBe(true);
  });

  describe('through sudo', () => {
    afterEach(() => {
      delete process.env[SUDO_LIMITED];
    });

    // setup as root (what sudo gives), over the same real files
    const asRoot = (flags: Flags) => {
      const util = utilWith({ isRoot: Effect.succeed(true) });
      const rooted = SetupCommand.make(
        util,
        config.Config.make(util),
        asking,
        settings,
        {} as SetupInit,
        {} as SetupInstall,
        {} as Apply,
        {} as NetworkSetup,
        {} as SetupReadiness,
      );
      quiet();
      return rooted.setup(path, flags, {
        ask: () => Effect.succeed(''),
        interactive: false,
        steps,
        facts: () => MACHINE,
      });
    };

    test('a limited sudo caller writes no config through the answers (isolation, storage, deploy): sudoedit instead', async () => {
      process.env[SUDO_LIMITED] = '1';
      for (const flags of [
        { admin: 'me@example.com', isolation: 'unconfined' },
        { admin: 'me@example.com', config_only: true },
        { admin: 'me@example.com', yes: true },
      ]) {
        const e = await failing(asRoot(flags));
        expect(e).toBeInstanceOf(Failed);
        expect(e.message).toContain(`sudoedit ${path}`);
      }
      expect(existsSync(path)).toBe(false);
      expect(ran).toEqual([]);
    });

    test('a limited sudo caller can still set up over the config they put there with sudoedit', async () => {
      await runSetup({ admin: 'me@example.com' });
      ran.length = 0;
      process.env[SUDO_LIMITED] = '1';
      await Effect.runPromise(asRoot({}));
      expect(ran).toEqual(['check', 'init', 'install', 'apply']);
    });

    test('root without sudo, and a caller with full sudo (the launcher sets nothing), write the config as before', async () => {
      await Effect.runPromise(asRoot({ admin: 'me@example.com', isolation: 'unconfined' }));
      expect(readFileSync(path, 'utf8')).toContain('isolation = "unconfined"');
      expect(ran).toEqual(['check', 'init', 'install', 'apply']);
    });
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
`),
    );
  });
  afterEach(() => {
    done();
  });

  // the service over a host that is root, with `value` on stdin (not at a terminal)
  function secretsOn(value = ''): ReturnType<typeof SecretsService.make> {
    return SecretsService.make(utilWith({ needRoot: () => Effect.void }), {
      ...nothingTyped,
      stdin: Effect.succeed(value),
    });
  }

  function put(name: string, value: string): { name: string; path: string } {
    quiet();
    return Effect.runSync(secretsOn(value).setSecret(cfg, name));
  }

  const listing = (): { name: string; about: string; set: boolean }[] => Effect.runSync(secretsOn().listing(cfg));

  test('saved root-only where agentlab reads it', () => {
    const result = put('cloudflare-api', 'value-42\n');
    expect(result.path).toBe(`${tmp}/secrets/cloudflare-api.token`);
    expect(readFileSync(result.path, 'utf8')).toBe('value-42\n');
    expect(statSync(result.path).mode & 0o7777).toBe(0o600);
    expect(OUT.messages.join('')).not.toContain('value-42');
  });

  test('companion secrets and unknown names', async () => {
    expect(put('companion/helper/work-tools.md', 'notes').path).toBe(`${tmp}/secrets/companions/helper/work-tools.md`);
    expect((await failure(() => put('companion/helper/password.txt', 'x'))).message).toContain(
      'not a secret of a companion',
    );
    // a chat app's secrets are its channel's, never the companion's
    expect((await failure(() => put('companion/tg/telegram-bot-token.txt', 'x'))).message).toContain(
      "a chat app's are its channel's",
    );
    expect(new Set(listing().map((r) => r.name))).not.toContain('companion/helper/bot-token.txt');
    expect(new Set(listing().map((r) => r.name))).toContain('companion/tg/work-tools.md');
    expect((await failure(() => put('companion/other/bot-token.txt', 'x'))).message).toContain("no companion 'other'");
    expect((await failure(() => put('github', 'x'))).message).toContain('unknown secret');
    expect((await failure(() => put('coolify', '\n'))).message).toContain('no value');
  });

  test('a secret is never readable by others', () => {
    // the file is created 0600 by an atomic write, so it never exists with a wider mode, not even while written
    const saved = put('companion/helper/work-tools.md', 'notes').path;
    const made = `${tmp}/secrets/tinyauth-session`;
    Effect.runSync(base.writeAtomic(made, 'abc', 0o600, { uid: AGENT_UID, gid: AGENT_UID }));
    for (const p of [saved, made]) {
      const st = statSync(p);
      expect(st.mode & 0o7777).toBe(0o600);
      if (process.getuid?.() === 0) expect([st.uid, st.gid]).toEqual([AGENT_UID, AGENT_UID]);
    }
    expect(readdirSync(dirname(made)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  test('the listing says what is saved', () => {
    put('coolify', 'c');
    const rows = Object.fromEntries(listing().map((r) => [r.name, r.set]));
    expect(rows['coolify']).toBe(true);
    expect(rows['cloudflare-api']).toBe(false);
  });
});

// A Cloudflare account as discovery reads it.
class FakeAccount implements CloudflareApi {
  readonly token = 'token';
  readonly calls: [string, string][] = [];
  readonly idps: Record<string, unknown>[];
  readonly orgStatus: number; // HTTP status the organization read fails with (0: it works)

  constructor(idps: Record<string, unknown>[] = [{ id: 'o1', name: 'One-time PIN' }], orgStatus = 0) {
    this.idps = idps;
    this.orgStatus = orgStatus;
  }

  call(method: Method, path: string): Effect.Effect<unknown, ApiError> {
    this.calls.push([method, path]);
    if (path.endsWith('/access/organizations') && this.orgStatus) {
      return Effect.fail(
        new ApiError({ message: `Cloudflare GET ${path}: HTTP ${this.orgStatus}`, status: this.orgStatus }),
      );
    }
    if (path === '/zones?name=example.com') {
      return Effect.succeed([{ id: 'z1', name: 'example.com', account: { id: 'acc1' } }]);
    }
    if (path.startsWith('/zones?name=')) return Effect.succeed([]);
    if (path === '/accounts') return Effect.succeed([{ id: 'acc1' }]);
    if (path.endsWith('/access/organizations')) return Effect.succeed({ auth_domain: 'acme.cloudflareaccess.com' });
    if (path.endsWith('/identity_providers')) return Effect.succeed(this.idps);
    return Effect.die(new Error(`unexpected ${method} ${path}`));
  }

  list(method: Method, path: string): Effect.Effect<Json[], ApiError> {
    return Effect.map(this.call(method, path), objs);
  }

  object(method: Method, path: string): Effect.Effect<Json, ApiError> {
    return Effect.map(this.call(method, path), obj);
  }
}

describe('Discover', () => {
  const net = networkWith();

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
    await run(net.api.discover(c, new FakeAccount()));
    expect([c.cloudflare.zone, c.cloudflare.account_id]).toEqual(['example.com', 'acc1']);
    expect(c.auth.cloudflare.team).toBe('acme');
  });

  test("a token that can't read the organization asks for the permission or the team", async () => {
    const e = await failure(() => run(net.api.discover(cfg(), new FakeAccount(undefined, 403))));
    expect(e.message).toContain('Access: Organizations → Edit');
    expect(e.message).toContain('[auth.cloudflare] team');
    expect(e.code).toBe(NEEDS);
  });

  test('other organization errors stay errors', async () => {
    const e = await Effect.runPromise(Effect.flip(net.api.discover(cfg(), new FakeAccount(undefined, 500))));
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).status).toBe(500);
  });

  test('a set team never reads the organization', async () => {
    const c = cfg('[auth.cloudflare]\nteam = "acme"');
    const api = new FakeAccount(undefined, 403);
    await run(net.api.discover(c, api));
    expect(api.calls.some(([, p]) => p.endsWith('/access/organizations'))).toBe(false);
    expect(c.cloudflare.zone).toBe('example.com');
  });

  test('explicit keys win', async () => {
    const c = cfg('[auth.cloudflare]\nteam = "other"\n[cloudflare]\naccount_id = "acc9"\nzone = "example.com"');
    const api = new FakeAccount();
    await run(net.api.discover(c, api));
    expect([c.cloudflare.account_id, c.auth.cloudflare.team]).toEqual(['acc9', 'other']);
    expect(api.calls).toEqual([]);
  });

  test('one login method is used straight away', () => {
    const c = cfg();
    expect(loginMethods(c, [{ id: 'g1', name: 'Google' }])).toEqual(['g1']);
    expect(loginMethods(c, [{ id: 'g1' }, { id: 'o1' }])).toEqual([]);
  });

  test('setup writes what it found into the config', async () => {
    const [tmp, done] = tempDir();
    try {
      const path = `${tmp}/cluster.toml`;
      writeFileSync(path, '[cluster]\nname = "t"\n\n[auth]\nadmins = ["b@example.com"]   # me\n');
      const c = cfg();
      await run(net.api.discover(c, new FakeAccount()));
      quiet();
      const cloud = net.api.session(c, new FakeAccount(), new Plan(false));
      await run(
        net.setup.remember(cloud, path, [
          ['cloudflare', 'zone', 'example.com'],
          ['auth.cloudflare', 'team', 'acme'],
        ]),
      );
      const written = config.parseToml(readFileSync(path, 'utf8')) as Record<string, Record<string, unknown>>;
      expect(written['cloudflare']?.['zone']).toBe('example.com');
      expect(at(written, 'auth', 'cloudflare', 'team')).toBe('acme');
    } finally {
      done();
    }
  });
});

// main over a host that is root, never the host's change lock, and the update's pull and re-run (and setup itself)
// answered by the test
const seamsWith = (
  updates: Partial<typeof UpdatesCommand.Service>,
  setup: SetupRun['setup'] = () => Effect.succeed({ config: '' }),
) => ({
  util: utilWith({ isRoot: Effect.succeed(true) }),
  lock: fakeLock(),
  services: Layer.mergeAll(
    Layer.succeed(UpdatesCommand, { shown: new WeakSet<object>(), ...updates } as typeof UpdatesCommand.Service),
    Layer.succeed(SetupCommand, { setup } as SetupRun),
  ),
});

describe('FreshCode', () => {
  async function runSetup(
    extra: string[] = [],
    pull: [string, string] | Failed = ['aaa', 'aaa'],
  ): Promise<{ pulled: unknown[]; reran: unknown[]; ran: number }> {
    const pulled: unknown[] = [];
    const reran: unknown[] = [];
    let ran = 0;
    const seams = seamsWith(
      {
        pull: (branch) => {
          pulled.push(branch);
          return pull instanceof Failed ? Effect.fail(pull) : Effect.succeed(pull);
        },
        rerun: (argv) =>
          Effect.sync(() => {
            reran.push(argv);
          }) as Effect.Effect<never>,
      },
      () => {
        ran++;
        return Effect.succeed({ config: '' });
      },
    );
    spyOn(process.stdout, 'write').mockImplementation(() => true);
    spyOn(process.stderr, 'write').mockImplementation(() => true);
    await main(['--json', 'setup', '--reach', 'me', ...extra], seams);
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
    const [tmp, done] = tempDir();
    try {
      const path = `${tmp}/cluster.toml`;
      writeFileSync(path, '[cluster]\nname = "t"\nnot_an_option = true\n');
      const pulled = mock((_branch: string) => Effect.succeed<[string, string]>(['aaa', 'bbb']));
      const rerun = mock(() => Effect.die(new Rerun()));
      spyOn(process.stdout, 'write').mockImplementation(() => true);
      let error: unknown;
      try {
        await main(['--json', '--config', path, 'update'], seamsWith({ pull: pulled, rerun }));
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(Rerun);
      expect(pulled).toHaveBeenCalledWith('main');
      expect(rerun).toHaveBeenCalledTimes(1);
    } finally {
      done();
    }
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
    const cf = mock(() => Effect.void);
    const { install } = setupWith({ network: { setup: cf } });
    await Effect.runPromise(install.tunnelFirst(cfg, env, '/etc/agentlab/cluster.toml'));
    return cf.mock.calls.length;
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
