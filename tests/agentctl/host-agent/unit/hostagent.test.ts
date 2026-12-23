// Ported from cli/tests/test_hostagent.py: the host agent's config, rendering, apply and status.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import {
  chmodSync,
  chownSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { accounts } from '@agentlab/core/accounts';
import * as config from '#agentctl/src/core/config.ts';
import { Failed, OUT, Plan, REPO, type RunOptions, type UtilApi } from '#agentctl/src/core/util.ts';
import { hostagent } from '#agentctl/src/features/host-agent/index.ts';
import { SUDO_LIMITED } from '#agentctl/src/features/privileges/index.ts';
import { Checks, pins as pinned, render } from '#agentctl/src/features/stacks/index.ts';
import {
  BASE,
  configOn,
  ONE,
  problems,
  quiet,
  resolve,
  type Sections,
  tempDir,
} from '#tests/agentctl/support/helpers.ts';
import { hostAgentWith, stoppedHost, type FakeHost } from '#tests/agentctl/support/hostagent.ts';
import { fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';

// the files it is made of and its code index's cache in a throwaway folder, never /etc or /var
let cacheRoot = '';
let paths: hostagent.HostPaths;
let host: FakeHost;
let ran: string[][];
let ha: ReturnType<typeof hostAgentWith>;
let PIN = '';

// the services over the case's host; `util` replaces parts of the Util (every command is kept in `ran`)
function make(util: Partial<UtilApi> = {}): ReturnType<typeof hostAgentWith> {
  const base = utilWith();
  return hostAgentWith(host, {
    run: (cmd, opts) => {
      ran.push(cmd);
      return base.run(cmd, opts);
    },
    ...util,
  });
}

beforeEach(async () => {
  cacheRoot = mkdtempSync(join(tmpdir(), 'agentctl-cbm-'));
  paths = {
    unit: `${cacheRoot}/unit`,
    dropIn: `${cacheRoot}/unit.d/10-agents-pool.conf`,
    codexRequirements: `${cacheRoot}/requirements.toml`,
    codeIndexCache: `${cacheRoot}/codebase-memory-mcp`,
  };
  host = stoppedHost(paths);
  ran = [];
  ha = make();
  PIN = pinned.codeIndexVersion((await Effect.runPromise(ha.pins.versions())).builds);
});

afterEach(() => {
  rmSync(cacheRoot, { recursive: true, force: true });
  quiet();
});

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);
const failure = <A, E>(effect: Effect.Effect<A, E>): Promise<E> => Effect.runPromise(Effect.flip(effect));
const plan = (dry: boolean): Plan => new Plan(dry, ha.util);
const writeIfChanged = (path: string, text: string): boolean => Effect.runSync(ha.util.writeIfChanged(path, text));

const POOLED = `/agentlab.slice/${hostagent.UNIT}`;

const binOf = (cfg: config.Cluster, version: string) => `${hostagent.codeIndexDir(cfg, version)}/codebase-memory-mcp`;

// codebase-memory-mcp as installed: any file in place runs as the pinned version
function codeIndexRuns(): void {
  host.codeIndexVersion = (bin) => Effect.sync(() => (existsSync(bin) ? `codebase-memory-mcp ${PIN}` : null));
}

// the host agent running in the pool, or as the case says
function running(active: boolean, cgroup = active ? POOLED : '', inside = false, stale = false): void {
  host.active = Effect.succeed(active);
  host.cgroup = Effect.succeed(cgroup);
  host.insideUnit = Effect.succeed(inside);
  host.accountsStale = () => Effect.succeed(stale);
}

function on(sections: Sections = {}): config.Cluster {
  return resolve(ONE, { host_agent__enabled: true, host_agent__port: 7181, ...sections });
}

describe('Config', () => {
  test('off by default and never in cluster.json', () => {
    const cfg = resolve(ONE);
    expect(cfg.host_agent.enabled).toBe(false);
    expect(JSON.parse(config.toJson(cfg))).not.toHaveProperty('host_agent');
  });

  test("on, it lives in its own folder and is the first admin's in the hub", () => {
    const cfg = on({ cluster__publish_address: '100.64.0.5' });
    const hostAgent = cfg.host_agent;
    expect([hostAgent.home, hostAgent.workspace]).toEqual([
      '/srv/agentlab/hostagent/home',
      '/srv/agentlab/hostagent/workspace',
    ]);
    expect(hostAgent.address).toBe('100.64.0.5'); // the published ports' address unless it has its own
    expect((JSON.parse(config.toJson(cfg)) as Record<string, unknown>)['host_agent']).toEqual({
      id: 'host',
      owner: 'boss@example.com',
      upstream: 'http://10.207.0.1',
      publish: { t3: 7181 },
      folder: '/srv/agentlab/hostagent',
      host: true,
    });
    expect(config.HOST_AGENT_ADDRESS).toBe(config.gateway(render.EDGE_SUBNET));
    // the dependency job tests on the machine now: an older file's deps_git_home still loads, and is not read
    const older = resolve(ONE, { updates__deps_git_home: '/srv/agentlab/hostagent/home' });
    expect(older.updates).not.toHaveProperty('deps_git_home');
    expect(problems(ONE, { updates__deps_git_home: '/home/owner' })).toBe('');
  });

  test('problems', () => {
    const port = { host_agent__enabled: true, host_agent__port: 7181 };
    expect(problems(BASE, port)).toContain('needs auth.mode "tailscale", "netbird" or "none"');
    expect(problems(ONE, { host_agent__enabled: true })).toContain('[host_agent] port');
    expect(problems(`${ONE}\n[hub]\npublish = 7181\n`, port)).toContain('already a published port');
    expect(problems(ONE, { ...port, host_agent__address: 'pc' })).toContain('must be an IP address');
    expect(problems(ONE, { host_agent__enabled: 'yes' })).toContain('enabled must be true or false');
    expect(problems(ONE.replace('id = "omar"', 'id = "host"'), port)).toContain("named 'host'");
    expect(problems(ONE, { host_agent__pool: 'sara' })).toContain("unknown key 'pool'");
  });

  test('T3 defaults to auto mode in the project folder, with no projects or context of its own', () => {
    const hostAgent = on().host_agent;
    expect([
      hostAgent.model,
      hostAgent.runtime_mode,
      hostAgent.thread_mode,
      hostAgent.projects,
      hostAgent.context,
    ]).toEqual(['', 'auto', 'local', [], '']);
    expect(hostagent.t3Defaults(on())).toEqual({ defaultRuntimeMode: 'auto', defaultThreadEnvMode: 'local' });
    const set = on({ host_agent__model: 'claude-opus-5-5', host_agent__thread_mode: 'worktree' });
    expect(hostagent.t3Defaults(set)).toEqual({
      defaultModelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' },
      defaultRuntimeMode: 'auto',
      defaultThreadEnvMode: 'worktree',
    });
    expect(hostagent.instanceOf('gpt-5.5')).toBe('codex');
    const listed = on({
      host_agent__projects: [{ name: 'Lab', path: '/srv/lab/' }],
      host_agent__context: '/etc/ctx.md',
    });
    expect(listed.host_agent.projects).toEqual([{ name: 'Lab', path: '/srv/lab' }]);
    expect(listed.host_agent.context).toBe('/etc/ctx.md');
  });

  test('never full access, and projects and context are absolute paths', () => {
    const port = { host_agent__enabled: true, host_agent__port: 7181 };
    expect(problems(ONE, { ...port, host_agent__runtime_mode: 'full-access' })).toContain('never bypass');
    expect(problems(ONE, { ...port, host_agent__runtime_mode: 'yolo' })).toContain('runtime_mode must be one of');
    expect(problems(ONE, { ...port, host_agent__thread_mode: 'cloud' })).toContain('thread_mode must be');
    expect(problems(ONE, { ...port, host_agent__model: 'two words' })).toContain('model must be a model id');
    expect(problems(ONE, { ...port, host_agent__context: 'ctx.md' })).toContain('context must be an absolute path');
    expect(problems(ONE, { ...port, host_agent__projects: 'lab' })).toContain('projects must be a list');
    const one = { name: 'Lab', path: '/srv/lab' };
    expect(problems(ONE, { ...port, host_agent__projects: [one, { ...one, name: 'Again' }] })).toContain(
      'listed twice',
    );
    expect(problems(ONE, { ...port, host_agent__projects: [{ name: 'Lab', path: 'lab' }] })).toContain(
      'path must be an absolute path',
    );
    expect(problems(ONE, { ...port, host_agent__projects: [{ path: '/srv/lab' }] })).toContain('needs a name');
    expect(problems(ONE, { ...port, host_agent__projects: [{ ...one, mode: 'x' }] })).toContain("unknown key 'mode'");
  });
});

describe("T3's defaults", () => {
  const want = { defaultRuntimeMode: 'auto', defaultThreadEnvMode: 'local' };

  test('fill in what is missing and leave the rest of T3 alone', () => {
    const got = hostagent.mergeT3({ theme: 'dark' }, want, {});
    expect(got).toEqual({ settings: { theme: 'dark', ...want }, set: Object.keys(want), kept: [] });
  });

  test("a value the person chose in T3 stays; one agentctl set follows the config's change", () => {
    const chosen = hostagent.mergeT3({ defaultThreadEnvMode: 'worktree' }, want, { defaultThreadEnvMode: 'local' });
    expect(chosen.kept).toEqual(['defaultThreadEnvMode']);
    expect(chosen.settings['defaultThreadEnvMode']).toBe('worktree');
    const changed = hostagent.mergeT3(
      { defaultThreadEnvMode: 'local' },
      { defaultThreadEnvMode: 'worktree' },
      { defaultThreadEnvMode: 'local' },
    );
    expect(changed.set).toEqual(['defaultThreadEnvMode']);
    expect(changed.settings['defaultThreadEnvMode']).toBe('worktree');
    expect(hostagent.mergeT3(want, want, {}).set).toEqual([]);
  });

  test('full access is never kept, even when the person chose it', () => {
    const got = hostagent.mergeT3({ defaultRuntimeMode: 'full-access' }, want, { defaultRuntimeMode: 'auto' });
    expect(got.settings['defaultRuntimeMode']).toBe('auto');
    expect(got.kept).toEqual([]);
  });
});

describe('Helpers in T3 child threads', () => {
  test("Claude Code's built-in subagents go through the image's hook, added once, keeping what is there", () => {
    const hook = '/ha/bin/use-t3-threads';
    const mine = { permissions: { defaultMode: 'auto' }, hooks: { Stop: [{ hooks: [] }] } };
    const once = hostagent.claudeSettings(JSON.stringify(mine), hook) ?? '';
    const doc = JSON.parse(once) as {
      permissions: { defaultMode: string };
      hooks: { Stop: unknown; PreToolUse: unknown };
    };
    expect(doc.permissions.defaultMode).toBe('auto');
    expect(doc.hooks.Stop).toEqual(mine.hooks.Stop);
    expect(doc.hooks.PreToolUse).toEqual([
      { matcher: '^(Agent|Task|TeamCreate)$', hooks: [{ type: 'command', command: hook, timeout: 5 }] },
    ]);
    expect((doc.permissions as { deny?: string[] }).deny).toEqual(hostagent.SUBAGENT_TOOLS);
    expect(hostagent.claudeSettings(once, hook)).toBeUndefined();
    expect(hostagent.claudeSettings('not json', hook)).toBeUndefined();
    expect(hostagent.WRAPPERS).toContain('use-t3-threads');
    const managed = readFileSync(
      join(import.meta.dir, '..', '..', '..', '..', 'image', 'claude-managed-settings.json'),
      'utf8',
    );
    expect(managed).toContain('^(Agent|Task|TeamCreate)$'); // the same matcher as the agents'
  });

  test("Codex's requirements are the image's with the hook at the host agent's link, and never replace somebody else's", async () => {
    const hook = '/ha/bin/use-t3-threads';
    const text = (await run(ha.settings.codexRequirements(undefined, hook))) ?? '';
    expect(text).toContain('multi_agent = false');
    expect(text).toContain('command = "/ha/bin/use-t3-threads"');
    expect(await run(ha.settings.codexRequirements(text, hook))).toBe(text);
    expect(await run(ha.settings.codexRequirements('allowed_sandbox_modes = []\n', hook))).toBeUndefined();
  });
});

describe('The context file', () => {
  test("Claude Code imports it, Codex's AGENTS.md names it, each once and keeping what is there", () => {
    expect(hostagent.claudeMd(undefined, '/ctx.md')).toBe('@/ctx.md\n');
    expect(hostagent.claudeMd('Be brief.\n', '/ctx.md')).toBe('@/ctx.md\n\nBe brief.\n');
    expect(hostagent.claudeMd('\n@/ctx.md\n\nBe brief.\n', '/ctx.md')).toBe('\n@/ctx.md\n\nBe brief.\n');
    expect(hostagent.agentsMd(undefined, '/ctx.md')).toBe(
      '# Host agent\n\nAt the start of every session read /ctx.md.\n',
    );
    expect(hostagent.agentsMd('# Mine', '/ctx.md')).toBe('# Mine\n\nAt the start of every session read /ctx.md.\n');
    expect(hostagent.agentsMd('Read /ctx.md first.\n', '/ctx.md')).toBe('Read /ctx.md first.\n');
  });
});

describe('The trust rule', () => {
  test("every folder a rendered container writes counts, read-only mounts don't", async () => {
    const writable = await run(ha.render.writableMounts(on()));
    expect(writable).toContain('/srv/agentlab/agents/sara/workspace');
    expect(writable).not.toContain('/srv/agentlab/agents'); // the hub reads no agent's T3, so it holds no root
    expect(writable).toContain('/srv/agentlab/secrets');
    expect(writable).not.toContain('/srv/agentlab/rendered');
  });

  test('a project or context inside one is left out; a folder that only holds one is fine', async () => {
    const cfg = on({
      host_agent__projects: [
        { name: 'Pool', path: '/srv/agentlab/agents/sara/workspace' },
        { name: 'All', path: '/srv/agentlab' },
      ],
      host_agent__context: '/srv/agentlab/companions/ctx.md',
    });
    const writable = [...(await run(ha.render.writableMounts(cfg))), '/data/coolify'];
    expect(await run(ha.state.unsafePaths(cfg, writable))).toEqual([
      ['/srv/agentlab/agents/sara/workspace', '/srv/agentlab/agents/sara/workspace'],
      ['/srv/agentlab/companions/ctx.md', '/srv/agentlab/companions'],
    ]);
    expect(hostagent.insideWritable('/data/coolify-old', ['/data/coolify'], (path) => path)).toBe('');
  });
});

describe('Setup', () => {
  // A host agent under `d` with its tools in place (empty files), set up for real but with systemd untouched.
  function fresh(d: string, sections: Sections = {}): config.Cluster {
    const cfg = on({ cluster__data: d, host_agent__model: 'claude-opus-5-5', ...sections });
    for (const rel of Object.values(hostagent.TOOLS)) {
      mkdirSync(dirname(`${cfg.host_agent.home}/${rel}`), { recursive: true });
      writeFileSync(`${cfg.host_agent.home}/${rel}`, '');
    }
    return cfg;
  }

  function mocks(projects: hostagent.LiveProject[] = []): { added: string[] } {
    quiet();
    const added: string[] = [];
    running(false);
    host.dockerMounts = Effect.succeed([]);
    host.projects = () => Effect.sync(() => [...projects, ...added.map((path) => ({ path, deleted: false }))]);
    host.addProject = (_cfg, p) =>
      Effect.sync(() => {
        added.push(p.path);
      });
    host.installCodeIndex = (_cfg, dir) =>
      Effect.sync(() => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(`${dir}/codebase-memory-mcp`, '');
        return '';
      });
    codeIndexRuns();
    return { added };
  }

  test('a codebase-memory-mcp that is there but does not run as the pin is installed again, then linked', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = fresh(d);
      paths.unit = `${d}/unit`;
      mocks();
      const bin = binOf(cfg, PIN);
      mkdirSync(dirname(bin), { recursive: true });
      writeFileSync(bin, '');
      let installed = false;
      host.installCodeIndex = () =>
        Effect.sync(() => {
          installed = true;
          return '';
        });
      host.codeIndexVersion = () => Effect.sync(() => (installed ? `codebase-memory-mcp ${PIN}` : null));
      await run(ha.ensure.ensure(cfg, plan(false), false));
      expect(OUT.changes.map((c) => c.change)).toContain(
        `install codebase-memory-mcp ${PIN} for the host agent's code index again (it did not run as that version)`,
      );
      expect(readlinkSync(hostagent.codeIndexLink(cfg))).toBe(bin);
      // a wrong version is installed again too
      quiet();
      installed = false;
      host.codeIndexVersion = () => Effect.sync(() => (installed ? PIN : 'codebase-memory-mcp 0.1.0'));
      await run(ha.ensure.ensure(cfg, plan(false), false));
      expect(installed).toBe(true);
    } finally {
      done();
    }
  });

  test('an install that still does not run as the pin is a warning and links nothing', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = fresh(d);
      paths.unit = `${d}/unit`;
      mocks();
      host.codeIndexVersion = () => Effect.succeed('codebase-memory-mcp 0.1.0');
      await run(ha.ensure.ensure(cfg, plan(false), false));
      expect(OUT.warnings.some((w) => w.includes('installed but does not run as that version'))).toBe(true);
      expect(() => lstatSync(hostagent.codeIndexLink(cfg))).toThrow();
    } finally {
      done();
    }
  });

  test('agent_tools_hours = 0 stops its Claude Code updating itself; any other value leaves that as it is', async () => {
    const [d, done] = tempDir();
    try {
      paths.unit = `${d}/unit`;
      mocks();
      const env = (hours: number) => run(ha.environment.environment(fresh(d, { updates__agent_tools_hours: hours })));
      expect((await env(0))['DISABLE_AUTOUPDATER']).toBe('1');
      expect(await env(6)).not.toHaveProperty('DISABLE_AUTOUPDATER');
    } finally {
      done();
    }
  });

  test("its code index's cache is a root-only folder outside its home, which codebase-memory-mcp takes", async () => {
    expect(hostagent.CODE_INDEX_CACHE).toBe('/var/cache/agentlab/host-agent/codebase-memory-mcp');
    const [d, done] = tempDir();
    try {
      const cfg = fresh(d);
      paths.unit = `${d}/unit`;
      mocks();
      const cache = paths.codeIndexCache;
      expect((await run(ha.environment.environment(cfg)))['CBM_CACHE_DIR']).toBe(cache);
      expect(await run(ha.environment.supervisord(cfg))).toContain(`CBM_CACHE_DIR="${cache}"`);
      await run(ha.ensure.ensure(cfg, plan(false), false));
      expect(statSync(cache).mode & 0o777).toBe(0o700);
      expect(OUT.warnings.filter((w) => w.includes('refuses'))).toEqual([]);
      // one it refuses is a warning naming why
      quiet();
      chmodSync(cache, 0o755);
      host.codeIndexCacheRefused = () => Effect.succeed(`codebase-memory-mcp refuses its cache ${cache}`);
      await run(ha.ensure.ensure(cfg, plan(false), false));
      expect(statSync(cache).mode & 0o777).toBe(0o700);
      expect(OUT.warnings).toContain(
        `the host agent's code index waits: codebase-memory-mcp refuses its cache ${cache}`,
      );
    } finally {
      done();
    }
  });

  test('a cache under a folder another person owns is refused, and the message names that folder', async () => {
    const [d, done] = tempDir();
    try {
      mkdirSync(`${d}/theirs/home`, { recursive: true });
      // as root the test hands a folder to someone else; otherwise the folders it makes are already someone else's
      const root = process.getuid?.() === 0;
      const [theirs, uid] = root ? [`${d}/theirs`, 1000] : [`${d}/theirs/home`, process.getuid?.() ?? -1];
      if (root) chownSync(theirs, uid, uid);
      const cache = `${d}/theirs/home/.cache/codebase-memory-mcp`;
      const foreign = await run(ha.probe.foreignOwner(cache));
      expect(foreign).toEqual({ path: theirs, uid });
      expect(await run(ha.probe.foreignOwner(cache, uid))).toBeNull();
      expect(
        hostagent.codeIndexCacheProblem(cache, 'codebase-memory-mcp: could not load saved runtime settings\n', foreign),
      ).toBe(
        `codebase-memory-mcp refuses its cache ${cache} (codebase-memory-mcp: could not load saved runtime settings): ` +
          `${theirs} is owned by uid ${uid}, and it takes only folders root owns`,
      );
      // the live cache: root's, or its user's on a rootless host agent
      const live = '/var/cache/agentlab/host-agent/codebase-memory-mcp';
      const owner = existsSync(live) ? statSync(live).uid : 0;
      expect(await run(ha.probe.foreignOwner(live, owner))).toBeNull();
    } finally {
      done();
    }
  });

  test('codebase-memory-mcp for its code index: the pinned version installed, then linked where its Accounts app looks', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = fresh(d);
      paths.unit = `${d}/unit`;
      mocks();
      const bin = binOf(cfg, PIN);
      const link = hostagent.codeIndexLink(cfg);
      expect((await run(ha.environment.environment(cfg)))['AGENT_CODEBASE_MEMORY']).toBe(link);
      // an older version linked, and one older still
      for (const old of ['0.1.0', '0.2.0']) {
        mkdirSync(hostagent.codeIndexDir(cfg, old), { recursive: true });
        writeFileSync(binOf(cfg, old), '');
      }
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(binOf(cfg, '0.2.0'), link);
      await run(ha.ensure.ensure(cfg, plan(false), false));
      expect(readlinkSync(link)).toBe(bin);
      expect(existsSync(hostagent.codeIndexDir(cfg, '0.2.0'))).toBe(true); // chats still running its server
      expect(existsSync(hostagent.codeIndexDir(cfg, '0.1.0'))).toBe(false);
      quiet();
      await run(ha.ensure.ensure(cfg, plan(false), false));
      expect(OUT.changes.filter((c) => c.change.includes('codebase-memory-mcp'))).toEqual([]); // installed once
    } finally {
      done();
    }
  });

  test('the code index before it (repowise) goes once the new one is linked', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = fresh(d);
      paths.unit = `${d}/unit`;
      mocks();
      const [oldLink, oldDir] = hostagent.oldCodeIndex(cfg);
      mkdirSync(`${oldDir}/0.62.0/bin`, { recursive: true });
      writeFileSync(`${oldDir}/0.62.0/bin/repowise`, '');
      mkdirSync(dirname(oldLink ?? ''), { recursive: true });
      symlinkSync(`${oldDir}/0.62.0/bin/repowise`, oldLink ?? '');
      await run(ha.ensure.ensure(cfg, plan(false), false));
      expect(OUT.changes.map((c) => c.change)).toContain('remove repowise, the code index before');
      expect(existsSync(oldDir ?? '')).toBe(false);
      expect(() => lstatSync(oldLink ?? '')).toThrow();
      expect(readlinkSync(hostagent.codeIndexLink(cfg))).toBe(binOf(cfg, PIN));
    } finally {
      done();
    }
  });

  test('a failed install is a warning and links nothing, so no server is registered', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = fresh(d);
      paths.unit = `${d}/unit`;
      mocks();
      host.installCodeIndex = () => Effect.succeed('exit 1: no network');
      await run(ha.ensure.ensure(cfg, plan(false), false));
      expect(OUT.warnings.some((w) => w.includes('code index waits') && w.includes('no network'))).toBe(true);
      expect(() => lstatSync(hostagent.codeIndexLink(cfg))).toThrow();
    } finally {
      done();
    }
  });

  test('--root writes a whole setup under a throwaway folder, root-only, and touches no systemd', async () => {
    const [d, done] = tempDir();
    try {
      const project = `${d}/repo`;
      mkdirSync(`${project}/.git`, { recursive: true });
      if (process.getuid?.() === 0) chownSync(project, 65534, 65534); // a repository root doesn't own
      writeFileSync(`${d}/ctx.md`, 'who you work for\n');
      const cfg = on({
        cluster__data: '/srv/agentlab',
        host_agent__model: 'claude-opus-5-5',
        host_agent__projects: [{ name: 'Repo', path: project }],
        host_agent__context: `${d}/ctx.md`,
      });
      const root = `${d}/throwaway`;
      const { added } = mocks();
      const hostAgent = cfg.host_agent;
      for (const rel of Object.values(hostagent.TOOLS)) {
        // its tools in place where --root puts its home, so no installer runs
        mkdirSync(dirname(`${root}${hostAgent.home}/${rel}`), { recursive: true });
        writeFileSync(`${root}${hostAgent.home}/${rel}`, '');
      }
      const dropIn = `${root}${hostagent.DROP_IN_PATH}`;
      mkdirSync(dirname(dropIn), { recursive: true });
      writeFileSync(dropIn, '[Service]\nSlice=agentlab.slice\n');
      writeFileSync(`${dirname(dropIn)}/20-mine.conf`, '[Service]\nNice=1\n');
      const got = await run(ha.ensure.setup(cfg, { dry: false, root }));
      expect(existsSync(dropIn)).toBe(false); // that one file only
      expect(existsSync(`${dirname(dropIn)}/20-mine.conf`)).toBe(true);
      expect(paths.dropIn).toBe(`${cacheRoot}/unit.d/10-agents-pool.conf`); // the real paths are left as they were
      expect(got.changes).toBeGreaterThan(0);
      expect(added).toEqual([project]);
      expect(ran.some((cmd) => cmd[0] === 'systemctl' || cmd[0] === 'systemd-run')).toBe(false);
      const home = `${root}${hostAgent.home}`;
      const folder = dirname(home);
      expect(readFileSync(`${root}${hostagent.UNIT_PATH}`, 'utf8')).toBe(
        hostagent.unit({ ...cfg, host_agent: { ...hostAgent, home, workspace: `${root}${hostAgent.workspace}` } }),
      );
      expect(JSON.parse(readFileSync(`${home}/${hostagent.T3_SETTINGS}`, 'utf8'))).toEqual({
        defaultModelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' },
        defaultRuntimeMode: 'auto',
        defaultThreadEnvMode: 'local',
      });
      expect(readFileSync(`${home}/${hostagent.CLAUDE_MD}`, 'utf8')).toBe(`@${d}/ctx.md\n`);
      expect(readFileSync(`${home}/${hostagent.AGENTS_MD}`, 'utf8')).toContain(`${d}/ctx.md`);
      const safe = Bun.spawnSync(['git', 'config', '--file', `${home}/.gitconfig`, '--get-all', 'safe.directory'])
        .stdout.toString()
        .trim();
      expect(safe).toBe(project);
      const mode = (p: string): number => statSync(p).mode & 0o777;
      for (const f of [home, `${folder}/run`, `${folder}/bin`, `${folder}/queue`, `${root}${hostAgent.workspace}`]) {
        expect(mode(f)).toBe(0o700);
      }
      expect(readFileSync(`${folder}/bin/docker`, 'utf8')).toBe(hostagent.dockerShim());
      expect(mode(`${folder}/bin/docker`)).toBe(0o755);
      for (const f of [
        `${folder}/supervisord.conf`,
        `${folder}/applied.json`,
        `${home}/.gitconfig`,
        `${home}/.claude/settings.json`,
        `${home}/${hostagent.T3_SETTINGS}`,
      ]) {
        expect(mode(f)).toBe(0o600);
      }
      expect(paths.unit).toBe(`${cacheRoot}/unit`); // put back
      quiet();
      expect((await run(ha.ensure.setup(cfg, { dry: false, root }))).changes).toBe(0); // idempotent
    } finally {
      done();
    }
  });

  test('--root is refused through a limited sudo when others can change the folder, and runs as before otherwise', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = fresh(d);
      mocks();
      chmodSync(d, 0o777); // anyone may make or swap what is inside, and no sticky bit
      const root = `${d}/throwaway`;
      const asRoot = make({ isRoot: Effect.succeed(true) });
      process.env[SUDO_LIMITED] = '1';
      const error = await failure(asRoot.ensure.setup(cfg, { dry: false, root }));
      expect((error as Error).message).toContain(`the --root folder ${root} can be changed by someone other than root`);
      expect(existsSync(root)).toBe(false);
      delete process.env[SUDO_LIMITED]; // root without sudo, or a caller with full sudo: the launcher never sets it
      expect((await run(asRoot.ensure.setup(cfg, { dry: true, root }))).root).toBe(root);
    } finally {
      delete process.env[SUDO_LIMITED];
      done();
    }
  });

  test('a dry run shows each file as a diff and writes nothing', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = fresh(d);
      mocks();
      paths.unit = `${d}/unit`;
      paths.dropIn = `${d}/10-agents-pool.conf`;
      writeFileSync(paths.dropIn, '[Service]\nSlice=agentlab.slice\n');
      await run(ha.ensure.ensure(cfg, plan(true)));
      const said = OUT.messages.join('\n');
      expect(said).toContain(`would set the host agent's T3 defaultModelSelection`);
      expect(said).toContain('+  "defaultRuntimeMode": "auto",');
      expect(said).toContain(`+++ ${d}/unit (after)`);
      expect(said).toContain('+Slice=agentlab.slice\n+CPUWeight=50');
      expect(said).toContain(`+  run|create) cmd=$1; shift; exec /usr/bin/docker "$cmd" ${hostagent.SHIM_CAP} "$@" ;;`);
      expect(said).toContain(`would remove ${d}/10-agents-pool.conf (the unit sets the slice itself now)`);
      expect(existsSync(paths.dropIn)).toBe(true);
      expect(existsSync(hostagent.dockerShimPath(cfg))).toBe(false);
      expect(existsSync(`${d}/unit`)).toBe(false);
      expect(existsSync(`${cfg.host_agent.home}/${hostagent.T3_SETTINGS}`)).toBe(false);
    } finally {
      done();
    }
  });

  test("the person's changes in T3 stay: a key they set, a project they removed", async () => {
    const [d, done] = tempDir();
    try {
      mkdirSync(`${d}/lab`);
      const cfg = fresh(d, { host_agent__projects: [{ name: 'Lab', path: `${d}/lab` }] });
      paths.unit = `${d}/unit`;
      mocks();
      await run(ha.ensure.ensure(cfg, plan(false), false));
      const settings = `${cfg.host_agent.home}/${hostagent.T3_SETTINGS}`;
      writeFileSync(settings, JSON.stringify({ defaultThreadEnvMode: 'worktree', defaultRuntimeMode: 'full-access' }));
      mocks([{ path: `${d}/lab`, deleted: true }]);
      await run(ha.ensure.ensure(cfg, plan(false), false));
      const after = JSON.parse(readFileSync(settings, 'utf8')) as Record<string, unknown>;
      expect(after['defaultThreadEnvMode']).toBe('worktree');
      expect(after['defaultRuntimeMode']).toBe('auto');
      expect(OUT.messages).toContain("the host agent's T3 keeps its own defaultThreadEnvMode (changed in T3)");
      expect(OUT.messages).toContain(`the host agent's T3 keeps Lab removed (${d}/lab was removed in T3)`);
      expect(OUT.changes.some((c) => c.change.startsWith('add the project'))).toBe(false);
    } finally {
      done();
    }
  });

  test('a project or context a container can write is left out with a warning', async () => {
    const [d, done] = tempDir();
    try {
      mkdirSync(`${d}/agents/sara/workspace`, { recursive: true });
      const cfg = fresh(d, {
        host_agent__projects: [{ name: 'Sara', path: `${d}/agents/sara/workspace` }],
        host_agent__context: `${d}/companions/ctx.md`,
      });
      paths.unit = `${d}/unit`;
      const { added } = mocks();
      await run(ha.ensure.ensure(cfg, plan(false), false));
      expect(added).toEqual([]);
      expect(existsSync(`${cfg.host_agent.home}/${hostagent.CLAUDE_MD}`)).toBe(false);
      expect(OUT.warnings.filter((w) => w.includes('a container can write it'))).toHaveLength(2);
    } finally {
      done();
    }
  });

  // a first install: the unit's files and systemd as a host without the host agent would have them
  function firstInstall(d: string, events: string[], slept: number[]): config.Cluster {
    mkdirSync(`${d}/lab`);
    const cfg = fresh(d, { host_agent__projects: [{ name: 'Lab', path: `${d}/lab` }] });
    paths.unit = `${d}/unit`;
    ha = make({
      run: fakeRun((cmd) => {
        events.push(cmd.join(' '));
        return undefined;
      }),
      sleep: (seconds) =>
        Effect.sync(() => {
          slept.push(seconds);
        }),
    });
    mocks();
    host.addProject = (_cfg, p) =>
      Effect.sync(() => {
        events.push(`add ${p.name}`);
      });
    return cfg;
  }

  test('a first install writes and starts the unit, then waits for its Accounts app, before any project goes in', async () => {
    const [d, done] = tempDir();
    try {
      const events: string[] = [];
      const slept: number[] = [];
      const cfg = firstInstall(d, events, slept);
      let polls = 0;
      host.answers = () => Effect.sync(() => events.includes(`systemctl restart ${hostagent.UNIT}`) && ++polls > 2);
      await run(ha.ensure.ensure(cfg, plan(false)));
      const at = (event: string): number => events.indexOf(event);
      expect(existsSync(paths.unit)).toBe(true);
      expect(at(`systemctl enable -q ${hostagent.UNIT}`)).toBeGreaterThan(-1);
      expect(at('add Lab')).toBeGreaterThan(at(`systemctl restart ${hostagent.UNIT}`));
      expect(slept).toEqual([hostagent.ACCOUNTS_POLL_S, hostagent.ACCOUNTS_POLL_S]);
      expect(OUT.warnings).toEqual([]);
      const applied = JSON.parse(readFileSync(hostagent.appliedPath(cfg), 'utf8')) as { projects?: string[] };
      expect(applied.projects).toEqual([`${d}/lab`]);
    } finally {
      done();
    }
  });

  test('an Accounts app that never answers is a warning, no project is noted as added, and the run goes on', async () => {
    const [d, done] = tempDir();
    try {
      const events: string[] = [];
      const slept: number[] = [];
      const cfg = firstInstall(d, events, slept);
      host.answers = () => Effect.succeed(false);
      await run(ha.ensure.ensure(cfg, plan(false)));
      expect(events).not.toContain('add Lab');
      expect(slept).toHaveLength(hostagent.ACCOUNTS_POLLS);
      expect(OUT.warnings.some((w) => w.includes('T3 projects are not added'))).toBe(true);
      expect(existsSync(hostagent.appliedPath(cfg))).toBe(false); // the next apply still adds Lab
    } finally {
      done();
    }
  });

  test('with no project there is no waiting for Accounts at all', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = fresh(d);
      paths.unit = `${d}/unit`;
      const slept: number[] = [];
      ha = make({
        run: fakeRun(() => undefined),
        sleep: (seconds) =>
          Effect.sync(() => {
            slept.push(seconds);
          }),
      });
      mocks();
      let asked = 0;
      host.answers = () =>
        Effect.sync(() => {
          asked++;
          return false;
        });
      await run(ha.ensure.ensure(cfg, plan(false)));
      expect([asked, slept]).toEqual([0, []]);
      expect(existsSync(hostagent.appliedPath(cfg))).toBe(true);
    } finally {
      done();
    }
  });

  test('setup needs the host agent on', async () => {
    const error = await failure(ha.ensure.setup(resolve(ONE), { dry: true, root: '' }));
    expect(error.message).toContain('the host agent is off');
  });

  test('rootless, its folder and code index cache are handed to the user when anything there is not theirs', async () => {
    const [d, done] = tempDir();
    try {
      const base = fresh(d);
      const cfg = { ...base, host_agent: { ...base.host_agent, user: 'sara' } };
      paths.unit = `${d}/unit`;
      mocks();
      let foreign = `${d}/hostagent/home/.claude/settings.json\n`;
      const real = utilWith();
      ha = make({
        run: (cmd, opts) => {
          ran.push(cmd);
          return cmd[0] === 'find' ? Effect.succeed([0, foreign] as [number, string]) : real.run(cmd, opts);
        },
      });
      await run(ha.ensure.ensure(cfg, plan(true), false));
      const chown = ['chown', '-R', 'sara:', hostagent.folder(cfg), dirname(paths.codeIndexCache)];
      expect(OUT.changes.some((c) => Bun.deepEquals(c.command, chown))).toBe(true);
      quiet();
      foreign = '';
      await run(ha.ensure.ensure(cfg, plan(true), false));
      expect(OUT.changes.some((c) => c.change.includes('to sara'))).toBe(false);
    } finally {
      done();
    }
  });
});

describe('Rendering', () => {
  test('the firewall keeps containers off its ports', () => {
    expect(render.firewall(resolve(ONE))).not.toContain('host agent');
    const rules = render.firewall(on());
    expect(rules).toContain('ip daddr 10.207.0.1 tcp dport 8790 iifname != { "al-edge", "lo" } counter drop');
    for (const bridges of ['docker0', 'br-*', 'al-*']) {
      expect(rules).toContain(`iifname "${bridges}" tcp dport 7181 counter drop`);
    }
    // routed out and back in
    expect(render.firewall(on({ cluster__publish_address: '0.0.0.0' }))).toContain(
      'fib daddr type local tcp dport 7181 counter drop',
    );
    expect(render.firewall(on({ cluster__publish_address: '100.64.0.5' }))).toContain(
      'ip daddr 100.64.0.5 tcp dport 7181',
    );
  });

  test("it runs the image's processes from its own folders only", async () => {
    const cfg = on({ cluster__publish_address: '100.64.0.5' });
    const conf = await run(ha.environment.supervisord(cfg));
    expect(conf).toContain('command=/srv/agentlab/hostagent/home/.local/bin/t3 serve --host 100.64.0.5 --port 7181');
    expect(conf).toContain('/apps/backend/src/entry/accounts.ts');
    expect(conf).toContain('command=/srv/agentlab/hostagent/bin/agent-teamclaude server --headless');
    expect(conf).toContain('ACCOUNTS_BIND="10.207.0.1"');
    expect(conf).toContain('AGENT_WORKSPACE="/srv/agentlab/hostagent/workspace"');
    expect(conf).toContain('AGENTLAB_PUBLISHED="t3=7181"');
    // nothing from a path a container can write: agents' folders are under <data>/agents
    for (const text of [conf, hostagent.unit(cfg), hostagent.path(cfg)]) {
      expect(text).not.toContain('/srv/agentlab/agents');
    }
    expect(hostagent.unit(cfg)).toContain(
      'ExecStart=/usr/bin/supervisord -n -c /srv/agentlab/hostagent/supervisord.conf',
    );
  });

  test("rootless by default: as the person running sudo agentctl, else its folder's owner; root only when set", () => {
    const asSara = configOn({ hostAgentUser: () => 'sara' });
    const port = { host_agent__enabled: true, host_agent__port: 7181 };
    expect(asSara.resolve(ONE, port).host_agent.user).toBe('sara');
    expect(asSara.resolve(ONE, { ...port, host_agent__user: 'root' }).host_agent.user).toBe('');
    expect(asSara.resolve(ONE, { ...port, host_agent__user: 'omar' }).host_agent.user).toBe('omar');
    expect(configOn({ hostAgentUser: () => 'Odd.Name' }).resolve(ONE, port).host_agent.user).toBe(''); // root
    const [d, done] = tempDir();
    const sudo = process.env['SUDO_USER'];
    try {
      const util = utilWith();
      const host = config.liveHost(util);
      process.env['SUDO_USER'] = 'sara';
      expect(host.hostAgentUser(d)).toBe('sara');
      process.env['SUDO_USER'] = 'root';
      expect(host.hostAgentUser('/')).toBe(''); // root's folder, root's apply
      expect(host.hostAgentUser(`${d}/missing`)).toBe('');
    } finally {
      if (sudo === undefined) delete process.env['SUDO_USER'];
      else process.env['SUDO_USER'] = sudo;
      done();
    }
  });

  test('it runs as root, or rootless as the user set', () => {
    expect(hostagent.unit(on())).not.toContain('User=');
    expect(hostagent.unit(on({ host_agent__user: 'root' }))).not.toContain('User=');
    expect(hostagent.unit(on({ host_agent__user: 'sara' }))).toContain('\nCPUWeight=50\nUser=sara\n');
    const port = { host_agent__enabled: true, host_agent__port: 7181 };
    for (const bad of ['Sara', 'a b', 'x\nUser=root', 5]) {
      expect(problems(ONE, { ...port, host_agent__user: bad })).toContain('user must be a Linux user name');
    }
  });

  test("it runs in the agents' pool at half an agent's CPU weight, or the one set", () => {
    expect(hostagent.unit(on())).toContain('\nSlice=agentlab.slice\nCPUWeight=50\n');
    expect(hostagent.unit(on({ host_agent__cpu_weight: 200 }))).toContain('\nCPUWeight=200\n');
    const port = { host_agent__enabled: true, host_agent__port: 7181 };
    for (const bad of [0, 10001, 1.5, '50']) {
      expect(problems(ONE, { ...port, host_agent__cpu_weight: bad })).toContain('cpu_weight must be a whole number');
    }
  });

  test('its docker, ahead of /usr/bin on its PATH, puts the containers it runs or creates in the pool', () => {
    const cfg = on();
    const dirs = hostagent.path(cfg).split(':');
    expect(hostagent.dockerShimPath(cfg)).toBe('/srv/agentlab/hostagent/bin/docker');
    expect(dirs.indexOf('/srv/agentlab/hostagent/bin')).toBeLessThan(dirs.indexOf('/usr/bin'));
    expect(dirs.indexOf('/srv/agentlab/hostagent/bin')).toBeLessThan(dirs.indexOf('/usr/local/bin'));
    const [d, done] = tempDir();
    try {
      // a fake docker that prints what it was given
      writeFileSync(`${d}/real`, '#!/bin/bash\necho "$*"\n');
      chmodSync(`${d}/real`, 0o755);
      writeFileSync(`${d}/docker`, hostagent.dockerShim().replaceAll(hostagent.DOCKER, `${d}/real`));
      chmodSync(`${d}/docker`, 0o755);
      const docker = (...args: string[]): string =>
        Bun.spawnSync([`${d}/docker`, ...args])
          .stdout.toString()
          .trim();
      expect(docker('run', '--rm', 'alpine', 'true')).toBe(`run ${hostagent.SHIM_CAP} --rm alpine true`);
      expect(docker('create', 'alpine')).toBe(`create ${hostagent.SHIM_CAP} alpine`);
      expect(docker('container', 'run', '-d', 'x')).toBe(`container run ${hostagent.SHIM_CAP} -d x`);
      expect(docker('container', 'ls')).toBe('container ls');
      expect(docker('ps', '-a')).toBe('ps -a');
      expect(docker('build', '-t', 'x', '.')).toBe('build -t x .'); // BuildKit's: outside the pool
    } finally {
      done();
    }
  });
});

describe('Apply', () => {
  // what a dry apply would change, the host agent as the case says (running, inside its own unit, an Accounts behind)
  async function changesOf(
    cfg: config.Cluster,
    unitPath: string,
    active = false,
    inside = false,
    cgroup = active ? POOLED : '',
    stale = false,
  ): Promise<string[]> {
    quiet();
    paths.unit = unitPath;
    paths.dropIn = `${unitPath}.d/10-agents-pool.conf`;
    running(active, cgroup, inside, stale);
    codeIndexRuns();
    await run(ha.ensure.ensure(cfg, plan(true)));
    return OUT.changes.map((c) => c.change);
  }

  test("run from the host agent's own terminal, it restarts the host agent only after agentctl exits", async () => {
    const [d, done] = tempDir();
    try {
      const changes = await changesOf(on({ cluster__data: d }), `${d}/unit`, true, true);
      expect(changes.at(-2)).toEndWith('once this agentctl exits'); // the note of what it set comes after the unit
      expect(OUT.changes.at(-2)?.command).toEqual(hostagent.restartAfterExit(process.pid));
      expect(hostagent.restartAfterExit(42)).toContain('Slice=agentlab.slice');
      expect(hostagent.restartAfterExit(42)).toContain('MemoryMax=64M');
      expect(hostagent.restartAfterExit(42).at(-1)).toBe(
        `while kill -0 42 2>/dev/null; do sleep 1; done; exec systemctl restart ${hostagent.UNIT}`,
      );
      // outside the pool, the same hand-off stops and starts it once agentctl is gone
      const moving = await changesOf(
        on({ cluster__data: d }),
        `${d}/unit`,
        true,
        true,
        `/system.slice/${hostagent.UNIT}`,
      );
      expect(moving.at(-2)).toBe(
        `move the host agent (T3 on ${on().host_agent.address}:7181) into agentlab.slice: stop it, then start it ` +
          'once this agentctl exits',
      );
      expect(OUT.changes.at(-2)?.command).toEqual(hostagent.restartAfterExit(process.pid, true));
      expect(hostagent.restartAfterExit(42, true).at(-1)).toBe(
        `while kill -0 42 2>/dev/null; do sleep 1; done; systemctl stop ${hostagent.UNIT}; ` +
          `exec systemctl start ${hostagent.UNIT}`,
      );
    } finally {
      done();
    }
  });

  test('on, it installs, writes and starts', async () => {
    const [d, done] = tempDir();
    try {
      const changes = await changesOf(on({ cluster__data: d }), `${d}/unit`);
      expect(changes).toContain(`create ${d}/hostagent/home`);
      expect(changes.some((c) => c.startsWith("install the host agent's claude"))).toBe(true);
      expect(changes).toContain("set the host agent's Claude Code to auto mode");
      expect(changes).toContain(`write ${d}/unit`);
      expect(changes.at(-2)).toStartWith('start the host agent');
      expect(changes.at(-1)).toBe('note what agentctl set in the host agent'); // after the unit: projects need it up
    } finally {
      done();
    }
  });

  // A host agent under `d` that needs nothing from apply: everything in place, its unit at `${d}/unit`.
  async function settledHost(d: string): Promise<config.Cluster> {
    const cfg = on({ cluster__data: d });
    const hostAgent = cfg.host_agent;
    for (const rel of [...Object.values(hostagent.TOOLS), '.claude/settings.json']) {
      mkdirSync(dirname(`${hostAgent.home}/${rel}`), { recursive: true });
      writeFileSync(`${hostAgent.home}/${rel}`, '');
    }
    for (const f of [hostAgent.workspace, `${d}/hostagent/run`, `${d}/hostagent/bin`, hostagent.queueDir(cfg)]) {
      mkdirSync(f, { recursive: true });
    }
    mkdirSync(paths.codeIndexCache, { mode: 0o700 });
    for (const name of hostagent.WRAPPERS) symlinkSync(join(REPO, 'image', name), `${d}/hostagent/bin/${name}`);
    const program = binOf(cfg, PIN);
    mkdirSync(dirname(program), { recursive: true });
    writeFileSync(program, '');
    symlinkSync(program, hostagent.codeIndexLink(cfg));
    chmodSync(hostAgent.home, 0o700);
    writeIfChanged(hostagent.supervisorConf(cfg), await run(ha.environment.supervisord(cfg)));
    writeIfChanged(`${d}/unit`, hostagent.unit(cfg));
    writeIfChanged(
      paths.codexRequirements,
      (await run(ha.settings.codexRequirements(undefined, `${d}/hostagent/bin/use-t3-threads`))) ?? '',
    );
    const applied = { t3: hostagent.t3Defaults(cfg), projects: [] };
    writeIfChanged(hostagent.appliedPath(cfg), `${JSON.stringify(applied, null, 2)}\n`);
    writeIfChanged(`${hostAgent.home}/${hostagent.T3_SETTINGS}`, JSON.stringify(hostagent.t3Defaults(cfg)));
    writeIfChanged(hostagent.dockerShimPath(cfg), hostagent.dockerShim());
    chmodSync(hostagent.dockerShimPath(cfg), 0o755);
    return cfg;
  }

  test('settle looks at the host agent once, then leaves it alone while nothing it is made of changed', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = await settledHost(d);
      quiet();
      paths.unit = `${d}/unit`;
      paths.dropIn = `${d}/unit.d/10-agents-pool.conf`;
      running(true);
      let stale = false;
      host.accountsStale = () => Effect.sync(() => stale);
      let looked = 0;
      host.projects = () =>
        Effect.sync(() => {
          looked++;
          return [];
        });
      codeIndexRuns();
      await run(ha.ensure.settle(cfg, plan(false), false));
      expect(looked).toBe(1);
      await run(ha.ensure.settle(cfg, plan(false), false));
      expect(looked).toBe(1); // not asked again
      expect(OUT.changes).toEqual([]);
      // a file it keeps changed (here by a person): looked at again
      writeFileSync(`${cfg.host_agent.home}/.claude/settings.json`, '{"model":"x"}');
      await run(ha.ensure.settle(cfg, plan(false), false));
      expect(looked).toBe(2);
      await run(ha.ensure.settle(cfg, plan(false), false));
      expect(looked).toBe(2);
      // a dry run always looks, and so does one that is not running, whatever was recorded
      await run(ha.ensure.settle(cfg, plan(true), false));
      expect(looked).toBe(3);
      host.active = Effect.succeed(false);
      await run(ha.ensure.settle(cfg, plan(true), false));
      expect(looked).toBe(4);
      host.active = Effect.succeed(true);
      // a release since Accounts started: only Accounts restarts, with nothing else looked at
      stale = true;
      const asked: string[][] = [];
      await run(ha.ensure.settle(cfg, new Plan(false, utilWith({ run: fakeRun(() => undefined, asked) })), false));
      expect(looked).toBe(4);
      expect(asked).toContainEqual(['supervisorctl', '-c', hostagent.supervisorConf(cfg), 'restart', 'accounts']);
      // a configured project or setting moves the key
      const key = await run(ha.ensure.settledKey(cfg));
      expect(await run(ha.ensure.settledKey(on({ cluster__data: d, host_agent__model: 'claude-opus-5-5' })))).not.toBe(
        key,
      );
    } finally {
      done();
    }
  });

  test('settle records nothing after a warning', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = await settledHost(d);
      cfg.host_agent.context = `${d}/missing-context.md`; // warned about every apply
      quiet();
      paths.unit = `${d}/unit`;
      running(true);
      let looked = 0;
      host.projects = () =>
        Effect.sync(() => {
          looked++;
          return [];
        });
      codeIndexRuns();
      await run(ha.ensure.settle(cfg, plan(false), false));
      await run(ha.ensure.settle(cfg, plan(false), false));
      expect(looked).toBe(2); // the warning is said again, not recorded as settled
    } finally {
      done();
    }
  });

  test('settled does nothing, and off removes only the unit', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = await settledHost(d);
      const hostAgent = cfg.host_agent;
      expect(await changesOf(cfg, `${d}/unit`, true)).toEqual([]);
      // a new release since Accounts started: only Accounts restarts, T3 keeps running
      expect(await changesOf(cfg, `${d}/unit`, true, false, POOLED, true)).toEqual([
        'restart the host agent’s Accounts on the new release',
      ]);
      expect(OUT.changes.at(-1)?.command).toEqual([
        'supervisorctl',
        '-c',
        hostagent.supervisorConf(cfg),
        'restart',
        'accounts',
      ]);
      // moved into the pool by hand: only the hand-made drop-in goes, no restart
      mkdirSync(`${d}/unit.d`);
      writeFileSync(`${d}/unit.d/10-agents-pool.conf`, '[Service]\nSlice=agentlab.slice\n');
      expect(await changesOf(cfg, `${d}/unit`, true)).toEqual([
        `remove ${d}/unit.d/10-agents-pool.conf (the unit sets the slice itself now)`,
      ]);
      // still outside the pool: a stop and a start, as a restart keeps its slice
      expect(await changesOf(cfg, `${d}/unit`, true, false, `/system.slice/${hostagent.UNIT}`)).toEqual([
        `remove ${d}/unit.d/10-agents-pool.conf (the unit sets the slice itself now)`,
        `move the host agent (T3 on ${hostAgent.address}:7181) into agentlab.slice: stop it, then start it`,
      ]);
      expect(OUT.changes.at(-1)?.command).toEqual([
        'sh',
        '-c',
        `systemctl stop ${hostagent.UNIT}; exec systemctl start ${hostagent.UNIT}`,
      ]);
      const off = resolve(ONE, { cluster__data: d });
      expect(await changesOf(off, `${d}/unit`)).toEqual([`turn the host agent off (its files stay in ${d}/hostagent)`]);
      expect(await changesOf(off, `${d}/none`)).toEqual([]);
    } finally {
      done();
    }
  });
});

describe('Status', () => {
  test('a pool account counts as a sign-in', async () => {
    const [home, done] = tempDir();
    try {
      expect(await run(ha.state.signedIn(home))).toEqual({ claude: false, codex: false, gh: false });
      mkdirSync(`${home}/.config`);
      writeFileSync(
        `${home}/.config/teamclaude.json`,
        JSON.stringify({ accounts: [{ name: 'a' }, { name: 'b', provider: 'codex', disabled: true }] }),
      );
      expect(await run(ha.state.signedIn(home))).toEqual({ claude: true, codex: false, gh: false });
    } finally {
      done();
    }
  });

  test('a sign-in file is read only as a regular file in its home, never through a link', async () => {
    const [home, done] = tempDir();
    try {
      expect(await run(ha.state.readSignIn(home, 'gh'))).toBeUndefined();
      mkdirSync(`${home}/.config/gh`, { recursive: true });
      writeFileSync(`${home}/elsewhere.yml`, 'github.com: {}');
      symlinkSync(`${home}/elsewhere.yml`, `${home}/.config/gh/hosts.yml`);
      expect(await run(ha.state.readSignIn(home, 'gh'))).toBeUndefined();
      rmSync(`${home}/.config/gh/hosts.yml`);
      writeFileSync(`${home}/.config/gh/hosts.yml`, 'github.com: {}');
      expect(await run(ha.state.readSignIn(home, 'gh'))).toBe('github.com: {}');
      expect(await run(ha.state.readSignIn(home, 'unknown'))).toBeUndefined();
      rmSync(`${home}/.config/gh/hosts.yml`);
      mkdirSync(`${home}/.config/gh/hosts.yml`);
      expect(await run(ha.state.readSignIn(home, 'gh'))).toBeUndefined();
    } finally {
      done();
    }
  });

  test('doctor checks the GitHub sign-in only when git_auth = "host-agent" needs it', async () => {
    const [d, done] = tempDir();
    try {
      running(true);
      ha = make({ isRoot: Effect.succeed(true) });
      const none = new Checks();
      await run(ha.checks.checks(on({ cluster__data: d }), none));
      expect(none.items.some((x) => x.id === 'host-agent-github')).toBe(false);

      const cfg = on({ cluster__data: d, updates__git_auth: 'host-agent' });
      const out = new Checks();
      await run(ha.checks.checks(cfg, out));
      const missing = out.items.find((x) => x.id === 'host-agent-github');
      expect(missing?.ok).toBe(false);
      expect(missing?.message).toContain('not signed in to GitHub');

      const hosts = `${cfg.host_agent.home}/${hostagent.SIGN_INS['gh']}`;
      mkdirSync(dirname(hosts), { recursive: true });
      writeFileSync(hosts, 'github.com:\n    oauth_token: gho_x\n');
      const signed = new Checks();
      await run(ha.checks.checks(cfg, signed));
      expect(signed.items.find((x) => x.id === 'host-agent-github')?.ok).toBe(true);

      const off = new Checks();
      paths.unit = '/nonexistent';
      await run(ha.checks.checks(resolve(ONE, { updates__git_auth: 'host-agent' }), off));
      expect(off.items.find((x) => x.id === 'host-agent-github')?.message).toContain('host agent: off');
    } finally {
      done();
    }
  });

  test('doctor only speaks when it is on or left behind', async () => {
    const c = new Checks();
    paths.unit = '/nonexistent';
    ha = make({ isRoot: Effect.succeed(false) });
    await run(ha.checks.checks(resolve(ONE), c));
    expect(c.items).toEqual([]);
    running(true);
    await run(ha.checks.checks(on(), c));
    expect(c.items.map((x) => x.id)).toEqual(['host-agent', 'host-agent-pool', 'host-agent-home']);
    expect(c.items[0]?.ok).toBe(true);
    expect(c.items[0]?.message).toBe(`host agent: running, T3 on ${on().host_agent.address}:7181`);
    expect(c.items[1]?.ok).toBe(true);
    host.cgroup = Effect.succeed(`/system.slice/${hostagent.UNIT}`);
    const outside = new Checks();
    await run(ha.checks.checks(on(), outside));
    expect(outside.items[1]?.ok).toBe(false);
    expect(outside.items[1]?.message).toBe(`host agent: outside agentlab.slice (/system.slice/${hostagent.UNIT})`);
  });

  test('doctor flags full access, a T3 behind its config, and paths a container can write', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = on({
        cluster__data: d,
        host_agent__projects: [{ name: 'Lab', path: `${d}/agents/sara/workspace` }],
      });
      running(true);
      ha = make({ isRoot: Effect.succeed(true) });
      const settings = `${cfg.host_agent.home}/${hostagent.T3_SETTINGS}`;
      mkdirSync(dirname(settings), { recursive: true });
      writeFileSync(
        settings,
        JSON.stringify({ defaultRuntimeMode: 'full-access', providerInstances: { codex: { enabled: false } } }),
      );
      const c = new Checks();
      await run(ha.checks.checks(cfg, c));
      const by = new Map(c.items.map((x) => [x.id, x]));
      expect(by.get('host-agent-paths')?.message).toBe(
        `host agent: left out, a container can write ${d}/agents/sara/workspace (via ${d}/agents/sara/workspace)`,
      );
      expect(by.get('host-agent-bypass')?.ok).toBe(false);
      expect(by.get('host-agent-setup')?.message).toBe(
        'host agent: T3 lacks defaultRuntimeMode, defaultThreadEnvMode, project Lab from [host_agent]',
      );
      expect(by.get('host-agent-sign-ins')?.message).toBe('host agent: not signed in to claude, gh'); // Codex is off
    } finally {
      done();
    }
  });
});

describe('host-agent pair', () => {
  // why `pair` fails
  async function pairFailure(label: string): Promise<string> {
    const error = await failure(ha.accounts.pair(on(), label));
    return error instanceof Failed ? error.message : 'not Failed';
  }

  // the Accounts app answering a curl with `answer` ([exit code, output]); every command it was run with is kept
  function answering(answer: [number, string]): { cmd: string[]; opts: RunOptions | undefined }[] {
    const asked: { cmd: string[]; opts: RunOptions | undefined }[] = [];
    ha = make({
      needRoot: () => Effect.void,
      run: (cmd, opts) =>
        Effect.sync(() => {
          asked.push({ cmd, opts });
          return answer;
        }),
    });
    return asked;
  }

  test("the host agent's Accounts app makes the link, asked from the host with its key", async () => {
    quiet();
    const link = {
      available: true,
      kind: 'app',
      url: 'https://t3/pair#token=tok',
      token: 'tok',
      expires: 'soon',
      id: 'p1',
    };
    const asked = answering([0, `${JSON.stringify(link)}\n200`]);
    const made = await run(ha.accounts.pair(on(), ''));
    expect(made).toEqual({ url: 'https://t3/pair#token=tok', expires: 'soon' });
    expect(asked).toHaveLength(1);
    const { cmd, opts } = asked[0] ?? { cmd: [], opts: undefined };
    expect(cmd[0]).toBe('curl');
    expect(cmd.at(-1)).toBe(`http://10.207.0.1:8790${accounts.pair.path}`);
    expect(cmd.join(' ')).toContain('"label":"host agent"');
    expect(opts?.input).toStartWith('x-accounts-key: '); // the key goes in on stdin, never in the command line
  });

  test('a refusal of the Accounts app fails the command with what it said', async () => {
    quiet();
    answering([0, `${JSON.stringify({ available: false, reason: 'T3 is not running' })}\n200`]);
    const failed = await pairFailure('phone');
    expect(failed).toBe('T3 could not make a pairing link: T3 is not running');
  });

  test('an Accounts app that does not answer fails the command', async () => {
    quiet();
    answering([7, 'curl: (7) Failed to connect']);
    const failed = await pairFailure('phone');
    expect(failed).toStartWith('T3 could not make a pairing link: unreachable');
  });
});

describe('Moving into the pool', () => {
  test('while its folder moves into the pool, apply leaves the restart to the move', async () => {
    const [d, done] = tempDir();
    try {
      quiet();
      paths.unit = `${d}/unit`;
      running(true, POOLED, true);
      codeIndexRuns();
      await run(ha.ensure.ensure(on({ cluster__data: d }), plan(true), true, true));
      const changes = OUT.changes.map((c) => c.change);
      expect(changes).toContain(`write ${d}/unit`);
      expect(changes.some((c) => c.includes('start the host agent'))).toBe(false);
    } finally {
      done();
    }
  });
});
