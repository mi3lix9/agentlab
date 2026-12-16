// Ported from cli/tests/test_preflight.py: the host checks before install, and the host's base packages.
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Effect } from 'effect';
import * as config from '#tests/agentctl/support/config.ts';
import { Needs, OUT, Plan } from '#agentctl/src/core/util.ts';
import { JRES, type PreflightHost, type Problem } from '#agentctl/src/features/setup/utils/preflight.ts';
import { fakeRun, type Answer } from '#tests/agentctl/support/layers.ts';
import { setupWith } from '#tests/agentctl/support/setup.ts';
import { quiet } from '#tests/agentctl/support/helpers.ts';

const BASE = `
[cluster]
name = "test"
domain = "agents.example.com"
hub_domain = "agents-hub.example.com"
deploy = "compose"
isolation = "sysbox"

[auth]
mode = "none"
admins = ["sara@example.com"]

[android]
enabled = true

[[agents]]
id = "sara"
owner = "sara@example.com"
`;

function cfg(change: (c: config.Cluster) => void = () => undefined): config.Cluster {
  const c = config.resolve(Bun.TOML.parse(BASE) as Record<string, unknown>);
  change(c);
  return c;
}

// apt-cache policy on a host whose apt has every package but `missing`.
function apt(missing: Iterable<string> = []): (cmd: string[]) => Answer {
  const gone = new Set(missing);
  return (cmd) => {
    if (cmd[0] === 'apt-cache' && cmd[1] === 'policy') {
      const name = cmd[2] ?? '';
      if (!gone.has(name)) return [0, `${name}:\n  Installed: (none)\n  Candidate: 1.0\n`];
      return [0, name.startsWith('openjdk') ? `${name}:\n  Installed: (none)\n  Candidate: (none)\n` : ''];
    }
    return [0, ''];
  };
}

beforeEach(() => {
  quiet();
});

afterEach(() => {
  mock.restore();
  quiet();
});

describe('Host', () => {
  const supported = (): PreflightHost => ({
    listsEmpty: Effect.succeed(false),
    wsl: Effect.succeed(false),
    release: Effect.succeed('6.12.0-generic'),
    machine: Effect.succeed('x86_64'),
    kvm: Effect.succeed(true),
  });
  const preflightOf = (host: Partial<PreflightHost> = {}, missing: Iterable<string> = []) =>
    setupWith({
      util: { run: fakeRun(apt(missing)), which: () => Effect.succeed('/usr/bin/x') },
      host: { ...supported(), ...host },
    }).preflight;

  const problems = (
    c: config.Cluster = cfg(),
    missing: Iterable<string> = [],
    host: Partial<PreflightHost> = {},
  ): Promise<Problem[]> => Effect.runPromise(preflightOf(host, missing).problems(c));

  test('a supported host has nothing to say', async () => {
    expect(await problems()).toEqual([]);
  });

  test('Java is the newest LTS the host has', async () => {
    expect(await Effect.runPromise(preflightOf({}, ['openjdk-17-jre-headless']).jre())).toBe('openjdk-21-jre-headless');
    expect(await Effect.runPromise(preflightOf({}, ['openjdk-21-jre-headless']).jre())).toBe('openjdk-25-jre-headless');
    expect(await Effect.runPromise(preflightOf({}, ['openjdk-21-jre-headless', 'openjdk-25-jre-headless']).jre())).toBe(
      'openjdk-17-jre-headless',
    );
  });

  test('no Java at all is named before installing', async () => {
    const found = await problems(cfg(), JRES);
    expect(found.map((p) => p[0])).toEqual(['host-android']);
    expect(found[0]?.[1]).toContain('Java 17+');
    expect(
      await problems(
        cfg((c) => (c.android.enabled = false)),
        JRES,
      ),
    ).toEqual([]);
  });

  test('Sysbox needs a new enough kernel and not WSL', async () => {
    expect((await problems(cfg(), [], { release: Effect.succeed('5.10.0') }))[0]?.[1]).toContain('5.12');
    expect(
      await problems(
        cfg((c) => (c.isolation = 'unconfined')),
        [],
        { release: Effect.succeed('5.10.0') },
      ),
    ).toEqual([]);
    expect(
      (await problems(cfg(), [], { release: Effect.succeed('6.12.0'), wsl: Effect.succeed(true) }))[0]?.[1],
    ).toContain('WSL');
  });

  test('Android needs KVM', async () => {
    expect((await problems(cfg(), [], { kvm: Effect.succeed(false) }))[0]?.[1]).toContain('/dev/kvm');
  });

  test('install stops before any step on an unsupported host', async () => {
    const ran: string[][] = [];
    const { install } = setupWith({
      util: { needRoot: () => Effect.void, run: fakeRun(() => undefined, ran) },
      preflight: { problems: () => Effect.succeed([['host-android', 'unsupported host: x', 'y']]) },
    });
    const error = await Effect.runPromise(Effect.flip(install.install(cfg(), '/etc/agentlab/cluster.toml')));
    expect(error).toBeInstanceOf(Needs);
    expect((error as Needs).message).toContain('unsupported host');
    expect(ran).toEqual([]);
  });
});

describe('BasePackages', () => {
  // dpkg -s on a host without `missing`; the install (lib.sh's apt_install through bash) exits with `rc`.
  function dpkg(missing: Iterable<string> = [], rc = 0) {
    const gone = new Set(missing);
    const installs: string[][] = [];
    const parts = {
      util: {
        which: () => Effect.succeed('/usr/bin/dpkg'),
        run: fakeRun((cmd) => {
          if (cmd[0] === 'dpkg' && cmd[1] === '-s') {
            const ok = !gone.has(cmd[2] ?? '');
            return [ok ? 0 : 1, ok ? 'Status: install ok installed\n' : ''];
          }
          installs.push(cmd);
          return [rc, 'E: Unable to locate package btrfs-progs\n'];
        }),
      },
    };
    return { installs, ...setupWith(parts) };
  }

  test('update and apply install only the missing ones', async () => {
    const { installs, install, util } = dpkg(['btrfs-progs']);
    await Effect.runPromise(install.basePackages(new Plan(false, util)));
    expect(installs).toHaveLength(1);
    const cmd = installs[0] ?? [];
    expect(cmd.slice(0, 2)).toEqual(['bash', '-c']);
    expect(cmd[3]).toEndWith('host/install/lib.sh'); // its apt_install: one copy of the apt code
    expect(cmd.slice(4)).toEqual(['btrfs-progs']);
    expect(OUT.changes.map((c) => c.change)).toEqual(['install missing host packages: btrfs-progs']);
    expect(OUT.warnings).toEqual([]);
  });

  test('nothing missing, nothing installed', async () => {
    const { installs, install, util } = dpkg();
    await Effect.runPromise(install.basePackages(new Plan(false, util)));
    expect(installs).toEqual([]);
  });

  test('a failed install is a warning with its fix', async () => {
    const { install, util } = dpkg(['btrfs-progs'], 100);
    await Effect.runPromise(install.basePackages(new Plan(false, util))); // no exception: apply goes on
    expect(OUT.warnings.join('\n')).toContain('run sudo apt-get install -y btrfs-progs');
  });

  test('a dry run only says it', async () => {
    const { installs, install, preflight, util } = dpkg(['btrfs-progs', 'psmisc']);
    await Effect.runPromise(install.basePackages(new Plan(true, util)));
    expect(installs).toEqual([]);
    expect(await Effect.runPromise(preflight.missingBase())).toEqual(['btrfs-progs', 'psmisc']);
  });
});
