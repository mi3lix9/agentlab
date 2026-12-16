// One `agentctl setup` on the machine the bad first install happened on: a fresh Debian VM behind a self-hosted NetBird
// with Docker 29 and Sysbox 0.6.7, no fuse3, containers whose resolver is NetBird's, a management URL written with /api
// and a host-agent project configured. The real setup, readiness checks, install steps and host agent run over a fake
// Util (nothing reaches the host); the test reads what happened, in order, from the commands it was asked to run.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { OUT, Plan, type UtilApi } from '#agentctl/src/core/util.ts';
import type { Apply } from '#agentctl/src/features/apply/command.ts';
import { hostagent } from '#agentctl/src/features/host-agent/index.ts';
import type { NetworkSetup } from '#agentctl/src/features/network/index.ts';
import { SecretsService } from '#agentctl/src/features/secrets/index.ts';
import { SetupAskService } from '#agentctl/src/features/setup/ask.service.ts';
import { SetupCommand } from '#agentctl/src/features/setup/command.ts';
import { SetupConfigService } from '#agentctl/src/features/setup/config.service.ts';
import type { SetupInit } from '#agentctl/src/features/setup/init.service.ts';
import { pins as pinned } from '#agentctl/src/features/stacks/index.ts';
import * as config from '#tests/agentctl/support/config.ts';
import { doctorWith } from '#tests/agentctl/support/doctor-with.ts';
import { NETBIRD, quiet, tempDir } from '#tests/agentctl/support/helpers.ts';
import { hostAgentWith, stoppedHost } from '#tests/agentctl/support/hostagent.ts';
import { machine, reported } from '#tests/agentctl/support/machine.ts';
import { setupWith } from '#tests/agentctl/support/setup.ts';

let tmp: string;
let done: () => void;

beforeEach(() => {
  [tmp, done] = tempDir();
  quiet();
});
afterEach(() => {
  done();
  quiet();
});

test('a fresh VM with an old Sysbox, no fuse3, containers that cannot resolve, a NetBird URL ending in /api and a host-agent project: one setup finishes', async () => {
  const path = `${tmp}/cluster.toml`;
  mkdirSync(`${tmp}/lab`);
  writeFileSync(
    path,
    `${NETBIRD.replace('data = "/srv/agentlab"', `data = "${tmp}"\nisolation = "sysbox"`).replace(
      'address = "100.64.1.5"',
      'address = "100.64.1.5"\nmanagement_url = "https://nb.example.com/api"',
    )}\n[host_agent]\nenabled = true\nport = 7181\n\n[[host_agent.projects]]\nname = "Lab"\npath = "${tmp}/lab"\n`,
  );
  mkdirSync(`${tmp}/secrets`, { recursive: true });
  writeFileSync(`${tmp}/secrets/netbird-token`, 'token\n');

  // the machine, and what each install step leaves on it
  const m = reported();
  m.answers = { 'https://nb.example.com/api/peers': { status: 401 } };
  const its = machine(
    m,
    (cmd) => {
      if (cmd[0] === 'bash' && cmd[1]?.endsWith('20-sysbox.sh')) {
        m.sysbox = '0.7.1';
        m.fuse3 = true;
      }
      return undefined;
    },
    { needRoot: () => Effect.void },
  );
  // every command and every project, in the order they happened
  const events: string[] = [];
  const base: UtilApi = {
    ...its.util,
    run: (cmd, opts) => {
      events.push(cmd.join(' '));
      return its.util.run(cmd, opts);
    },
  };

  // the host agent as apply leaves it: its Accounts app answers once its unit is started
  const unit = `${tmp}/unit`;
  const paths = {
    unit,
    dropIn: `${unit}.d/10-agents-pool.conf`,
    codexRequirements: `${tmp}/requirements.toml`,
    codeIndexCache: `${tmp}/codebase-memory-mcp`,
  };
  const host = stoppedHost(paths);
  const ha = hostAgentWith(host, {
    run: (cmd, opts) => base.run(cmd, opts),
    sleep: () => Effect.void,
    needRoot: () => Effect.void,
  });
  const pin = pinned.codeIndexVersion((await Effect.runPromise(ha.pins.versions())).builds);
  host.answers = () => Effect.sync(() => events.includes(`systemctl restart ${hostagent.UNIT}`));
  host.addProject = (_c, p) =>
    Effect.sync(() => {
      events.push(`add project ${p.name}`);
    });
  host.installCodeIndex = (_c, dir) =>
    Effect.sync(() => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(`${dir}/codebase-memory-mcp`, '');
      return '';
    });
  host.codeIndexVersion = (bin) => Effect.sync(() => (existsSync(bin) ? `codebase-memory-mcp ${pin}` : null));

  // setup over it: the real readiness checks, install steps and command
  const over = setupWith({
    util: base,
    readinessHost: its.host,
    preflight: { problems: () => Effect.succeed([]), missingBase: () => Effect.succeed([]) },
    images: {
      ensure: () =>
        Effect.sync(() => {
          events.push('images');
        }) as never,
    },
  });
  const probe = doctorWith({ probe: { tailscaleCli: Effect.succeed(null), isWsl: Effect.succeed(false) } }).probe;
  const nothingTyped = { isatty: Effect.succeed(false), stdin: Effect.succeed(''), prompt: () => Effect.succeed('') };
  const command = SetupCommand.make(
    base,
    config.Config.make(base),
    SetupAskService.make(base),
    SetupConfigService.make(base, probe, SecretsService.make(base, nothingTyped)),
    {} as SetupInit,
    over.install,
    {} as Apply,
    {} as NetworkSetup,
    over.readiness,
  );
  const result = await Effect.runPromise(
    command.setup(
      path,
      {},
      {
        interactive: false,
        steps: {
          check: (cfg) => over.readiness.check(cfg),
          init: () =>
            Effect.sync(() => {
              events.push('init');
            }),
          install: (cfg) => over.install.install(cfg, path),
          cloudflare: () => Effect.void,
          apply: (cfg) =>
            Effect.gen(function* applying() {
              for (const rel of Object.values(hostagent.TOOLS)) {
                mkdirSync(dirname(`${cfg.host_agent.home}/${rel}`), { recursive: true });
                writeFileSync(`${cfg.host_agent.home}/${rel}`, '');
              }
              yield* ha.ensure.ensure(cfg, new Plan(false, ha.util));
            }),
        },
      },
    ),
  );

  expect(result.open?.hub).toBeDefined(); // it finished
  const at = (needle: string): number => events.findIndex((e) => e.includes(needle));
  const before = (a: string, b: string): void => {
    expect(at(a)).toBeGreaterThan(-1);
    expect(at(b)).toBeGreaterThan(-1);
    expect(at(a)).toBeLessThan(at(b));
  };

  // 1. the machine was checked before anything changed, and the management URL was asked once, as /api/peers
  before('docker run', 'init');
  expect(its.gets).toContain('https://nb.example.com/api/peers');
  expect(its.gets.some((u) => u.includes('/api/api'))).toBe(false);

  // 2. Docker's DNS was fixed (merged into daemon.json, Docker restarted) before the first step that builds with it
  before('systemctl restart docker', '15-valkey.sh');
  expect(JSON.parse(m.daemon ?? '')).toEqual({
    'log-driver': 'json-file',
    runtimes: { 'sysbox-runc': { path: '/usr/bin/sysbox-runc' } },
    dns: ['203.0.113.7'],
  });
  expect(m.containersResolve).toBe(true);
  expect(OUT.messages.filter((l) => l.includes("containers couldn't resolve names: set Docker's dns to"))).toHaveLength(
    1,
  );

  // 3. the Sysbox step ran with the pin and left Sysbox 0.7.1 and fuse3
  expect(its.calls.some((c) => c[0] === 'bash' && c[1]?.endsWith('20-sysbox.sh'))).toBe(true);
  expect(m.sysbox).toBe('0.7.1');
  expect(m.fuse3).toBe(true);

  // 4. the images, then the host agent: its unit written and started first, its project added after
  before('15-valkey.sh', 'images');
  before('images', `systemctl restart ${hostagent.UNIT}`);
  before(`systemctl restart ${hostagent.UNIT}`, 'add project Lab');
  expect(readFileSync(unit, 'utf8')).toContain('[Service]');
});
