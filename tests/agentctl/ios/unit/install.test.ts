// `agentctl ios install` and the per-agent runtime clone, with every host program faked: what is run, in what order,
// and what is skipped when it is already there.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentCfg, Cluster } from '#agentctl/src/core/config.ts';
import { Failed, OUT, Plan, type RunOptions } from '#agentctl/src/core/util.ts';
import { IosInstallService, cloneRuntime, ios } from '#agentctl/src/features/ios/index.ts';
import { quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith, type Answer } from '#tests/agentctl/support/layers.ts';

const SHA = 'f38227cac056c13b43a614f31696ca0e5d791454';
const RUNTIME = 'ios-27.2-24B8117-arm64';

let tmps: (() => void)[] = [];
beforeEach(() => {
  quiet();
});
afterEach(() => {
  for (const done of tmps) done();
  tmps = [];
  quiet();
});

// a cluster on a temporary data folder, iOS on, its agents' folders made
function cluster(enabled = true): Cluster {
  const [dir, done] = tempDir();
  tmps.push(done);
  const cfg = resolve(undefined, { ios__enabled: enabled });
  cfg.data = join(dir, 'data');
  cfg.agents.forEach((a, i) => {
    a.path = join(dir, `agent${i}`);
    mkdirSync(a.path, { recursive: true });
  });
  return cfg;
}

// the agent at `i`: a cluster that has fewer is the test's mistake
const agentAt = (cfg: Cluster, i: number): AgentCfg => {
  const a = cfg.agents[i];
  if (!a) throw new Error(`no agent ${i}`);
  return a;
};

const touch = (path: string): void => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, '');
};

interface Host {
  calls: string[][];
  opts: RunOptions[];
  service: ReturnType<typeof IosInstallService.make>;
  util: ReturnType<typeof utilWith>;
}

// The host's programs, as they leave their files: python3 with `python`, x86sim writing what it fetches
function host(cfg: Cluster, python = 'Python 3.12.3', filesystem = 'btrfs'): Host {
  const p = ios.pathsOf(cfg);
  const calls: string[][] = [];
  const opts: RunOptions[] = [];
  const answer = (cmd: string[], o: RunOptions): Answer => {
    opts.push(o);
    const line = cmd.join(' ');
    if (line === 'python3 --version') return [0, python];
    if (cmd[1] === '-m' && cmd[2] === 'venv') touch(join(p.venv, 'bin', 'simbox'));
    if (cmd[0]?.endsWith('/simbox') && cmd[1] === 'engine')
      touch(join(p.simbox, 'engine', 'x86sim', 'current', 'x86sim.AppImage'));
    if (cmd[0] === 'install') touch(p.appimage);
    if (cmd[0] === p.appimage && cmd.slice(1, 4).join(' ') === 'ctl xip applesim')
      mkdirSync(p.applesim, { recursive: true });
    if (cmd[0] === p.appimage && cmd[2] === 'download-xcode') mkdirSync(p.applesim, { recursive: true });
    if (cmd[0] === p.appimage && cmd[1] === 'runtime')
      mkdirSync(join(p.runtimes, cmd[3] === '24C1' ? 'ios-27.3-24C1-arm64' : RUNTIME), { recursive: true });
    if (cmd[0] === 'stat') return [0, filesystem];
    return undefined;
  };
  const util = utilWith({ run: fakeRun(answer, calls), needRoot: () => Effect.void });
  return { calls, opts, util, service: IosInstallService.make(util) };
}

const lines = (h: Host): string[] => h.calls.map((c) => c.join(' '));
const run = (h: Host, cfg: Cluster, xip: string | null = null, runtime: string | null = null) =>
  Effect.runPromise(h.service.install(cfg, { xip, runtime }));

describe('agentctl ios install', () => {
  test('with an Xcode.xip: simbox at the pinned commit, the engine, the parts and the runtime build', async () => {
    const cfg = cluster();
    const p = ios.pathsOf(cfg);
    const xip = join(p.root, '..', 'Xcode.xip');
    touch(xip);
    const h = host(cfg);
    await run(h, cfg, xip);
    const got = lines(h);
    expect(got).toContain(`python3 -m venv ${p.venv}`);
    expect(got).toContain(`${p.venv}/bin/pip install --quiet git+https://github.com/anshpay/simbox@${SHA}`);
    const engine = h.calls.findIndex((c) => c.slice(1).join(' ') === 'engine install --backend x86sim --tag v0.12.8');
    expect(h.opts[engine]?.env?.['SIMBOX_HOME']).toBe(p.simbox);
    expect(got).toContain(`install -m 0755 ${p.simbox}/engine/x86sim/current/x86sim.AppImage ${p.appimage}`);
    expect(got).toContain(`${p.appimage} ctl xip applesim ${xip}`);
    expect(got.some((l) => l.includes('account'))).toBe(false);
    const fetch = h.calls.findIndex((c) => c.slice(1).join(' ') === 'runtime fetch 24B8117');
    expect(fetch).toBeGreaterThan(got.indexOf(`${p.appimage} ctl xip applesim ${xip}`));
    // x86sim's data lands under the shared folder, with the terminal attached
    expect(h.opts[fetch]?.env?.['X86SIM_DATA']).toBe(p.root);
    expect(h.opts[fetch]?.env?.['HOME']).toBe(p.home);
    expect(h.opts[fetch]?.capture).toBe(false);
  });

  test('without --xip: Apple ID sign-in, then the Xcode download, in that order', async () => {
    const cfg = cluster();
    const p = ios.pathsOf(cfg);
    const h = host(cfg);
    await run(h, cfg);
    const got = lines(h);
    const login = got.indexOf(`${p.appimage} account login`);
    const download = got.indexOf(`${p.appimage} account download-xcode`);
    expect(login).toBeGreaterThan(-1);
    expect(download).toBeGreaterThan(login);
    expect(got.some((l) => l.includes('ctl xip'))).toBe(false);
    const signIn = h.calls.findIndex((c) => c[2] === 'login');
    expect(h.opts[signIn]?.capture).toBe(false);
  });

  test('a rerun skips what exists: simbox, the engine, the parts, the runtime', async () => {
    const cfg = cluster();
    const p = ios.pathsOf(cfg);
    touch(join(p.venv, 'bin', 'simbox'));
    writeFileSync(join(p.venv, '.agentlab-simbox'), `${SHA}\n`);
    touch(p.appimage);
    writeFileSync(join(p.root, '.agentlab-x86sim'), 'v0.12.8\n');
    mkdirSync(p.applesim, { recursive: true });
    mkdirSync(join(p.runtimes, RUNTIME), { recursive: true });
    const h = host(cfg);
    const done = await run(h, cfg);
    expect(
      lines(h).filter(
        (l) =>
          !l.startsWith('python3 --version') &&
          !l.includes('chmod') &&
          !l.includes('ln -sfn') &&
          !l.startsWith('stat') &&
          !l.startsWith('rm ') &&
          !l.startsWith('cp ') &&
          !l.startsWith('chown') &&
          !l.startsWith('mkdir') &&
          !l.startsWith('mv '),
      ),
    ).toEqual([]);
    expect(done.runtime).toBe(RUNTIME);
  });

  test('an engine installed at another tag than versions.json pins is installed again', async () => {
    const cfg = cluster();
    const p = ios.pathsOf(cfg);
    touch(join(p.venv, 'bin', 'simbox'));
    writeFileSync(join(p.venv, '.agentlab-simbox'), `${SHA}\n`);
    touch(p.appimage);
    writeFileSync(join(p.root, '.agentlab-x86sim'), 'v0.12.7\n');
    mkdirSync(p.applesim, { recursive: true });
    mkdirSync(join(p.runtimes, RUNTIME), { recursive: true });
    const h = host(cfg);
    await run(h, cfg);
    expect(h.calls.some((c) => c.slice(1).join(' ') === 'engine install --backend x86sim --tag v0.12.8')).toBe(true);
  });

  test('--runtime names another build', async () => {
    const cfg = cluster();
    const p = ios.pathsOf(cfg);
    mkdirSync(p.applesim, { recursive: true });
    const h = host(cfg);
    await run(h, cfg, null, 'ios-27.3-24C1-arm64');
    expect(lines(h)).toContain(`${p.appimage} runtime fetch 24C1`);
    expect(OUT.warnings.join('\n')).toContain(`agents run [ios] runtime ${RUNTIME}: set it to ios-27.3-24C1-arm64`);
  });

  test('python older than 3.12 fails before anything is installed', async () => {
    const cfg = cluster();
    const h = host(cfg, 'Python 3.11.9');
    const error = await Effect.runPromise(Effect.flip(h.service.install(cfg, { xip: null, runtime: null })));
    expect(error).toBeInstanceOf(Failed);
    expect(error.message).toContain('Python 3.12 or newer');
    expect(lines(h).filter((l) => l.includes('pip') || l.includes('venv'))).toEqual([]);
  });

  test('a missing Xcode.xip and a bad runtime name fail with their own message', async () => {
    const cfg = cluster();
    const h = host(cfg);
    const missing = await Effect.runPromise(
      Effect.flip(h.service.install(cfg, { xip: '/nope/Xcode.xip', runtime: null })),
    );
    expect(missing.message).toContain('/nope/Xcode.xip does not exist');
    const bad = await Effect.runPromise(Effect.flip(h.service.install(cfg, { xip: null, runtime: '../x' })));
    expect(bad.message).toContain('is not a runtime name');
  });

  test('every agent without a clone gets one, and one that has it is left alone', async () => {
    const cfg = cluster();
    const p = ios.pathsOf(cfg);
    touch(join(p.venv, 'bin', 'simbox'));
    writeFileSync(join(p.venv, '.agentlab-simbox'), `${SHA}\n`);
    touch(p.appimage);
    mkdirSync(p.applesim, { recursive: true });
    mkdirSync(join(p.runtimes, RUNTIME), { recursive: true });
    mkdirSync(ios.cloneOf(agentAt(cfg, 0), cfg.ios.runtime), { recursive: true });
    const h = host(cfg);
    const done = await run(h, cfg);
    const golden = join(p.runtimes, RUNTIME);
    const dst = ios.cloneOf(agentAt(cfg, 1), cfg.ios.runtime);
    expect(done.clones).toEqual([dst]);
    expect(lines(h)).toContain(`cp -a --reflink=auto ${golden} ${dst}.partial`);
    expect(lines(h)).toContain(`chown -R 1000:1000 ${dst}.partial`);
    expect(lines(h)).toContain(`mv ${dst}.partial ${dst}`);
    expect(lines(h).filter((l) => l.startsWith('cp '))).toHaveLength(1);
  });
});

describe('the runtime clone apply makes', () => {
  test('nothing when iOS is off, or when the runtime is not installed yet (said once per agent)', async () => {
    const off = cluster(false);
    const h = host(off);
    expect(await Effect.runPromise(cloneRuntime(h.util, off, agentAt(off, 0), new Plan(false, h.util)))).toBe(false);
    const on = cluster();
    const g = host(on);
    expect(await Effect.runPromise(cloneRuntime(g.util, on, agentAt(on, 0), new Plan(false, g.util)))).toBe(false);
    expect(OUT.warnings.some((w) => w.includes('agentctl ios install'))).toBe(true);
    expect(lines(g).filter((l) => l.startsWith('cp '))).toEqual([]);
  });

  test('a dry run plans the clone and copies nothing; a filesystem that cannot share data is warned about', async () => {
    const cfg = cluster();
    mkdirSync(ios.goldenOf(cfg), { recursive: true });
    const h = host(cfg, 'Python 3.12.3', 'ext2/ext3');
    const a = agentAt(cfg, 0);
    expect(await Effect.runPromise(cloneRuntime(h.util, cfg, a, new Plan(true, h.util)))).toBe(true);
    expect(OUT.changes.map((c) => c.change)).toEqual([
      `clone the iOS runtime for ${a.id} into ${ios.cloneOf(a, cfg.ios.runtime)}`,
    ]);
    expect(lines(h).filter((l) => l.startsWith('cp '))).toEqual([]);
    expect(OUT.warnings.some((w) => w.includes('full copy'))).toBe(true);
  });
});
