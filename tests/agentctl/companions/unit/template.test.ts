// Ported from cli/tests/test_template.py: merging the companion template into an agent's checkout.
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Effect, Exit } from 'effect';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { runtime } from '@agentlab/core/runtime';
import { replaceFile } from '@agentlab/platform/files/safe';
import type { Cluster } from '#agentctl/src/core/config.ts';
import { deploy, render, type StacksDeploy } from '#agentctl/src/features/stacks/index.ts';
import type { CompanionsCheckout } from '#agentctl/src/features/companions/checkout.service.ts';
import { mergeAsk, mountMap, statePath, type Result } from '#agentctl/src/features/companions/utils/template.ts';
import { Failed, OUT, Plan } from '#agentctl/src/core/util.ts';
import { applyWith } from '#tests/agentctl/support/applysteps.ts';
import { companionsWith, type CompanionsParts } from '#tests/agentctl/support/companions.ts';
import { companion, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';

// apply's files over a util, with the companions' real template writer
function applying(run: ReturnType<typeof fakeRun>) {
  const util = utilWith({ run });
  return applyWith(util, { build: companionsWith({ util }).build }).files;
}

const ME = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
// What an Effect fails with.
const failing = <A, E extends Error>(effect: Effect.Effect<A, E>): Promise<E> => Effect.runPromise(Effect.flip(effect));
// the template's package.json one dependency per line, so each is its own hunk in a merge
const DEPS_OLD = '{"dependencies": {\n"@slack/bolt": "4.4.0",\n"zod": "4.1.0",\n"jose": "6.0.0"}}\n';
const DEPS_NEW = '{"dependencies": {\n"@slack/bolt": "4.5.0",\n"zod": "4.2.1",\n"jose": "6.1.0"}}\n';

function sh(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync(['git', '-C', cwd, ...ME, ...args], { stdout: 'pipe', stderr: 'pipe' });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function treeBytes(folder: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) {
        if (name !== '.git') walk(p);
      } else {
        out[relative(folder, p)] = readFileSync(p, 'base64');
      }
    }
  };
  walk(folder);
  return out;
}

afterEach(() => {
  mock.restore();
  quiet();
});

describe('Template', () => {
  let tmp: string;
  let done: () => void;
  let src: string;
  let co: string;
  let cfg: Cluster;
  let restarts: string[];
  let comesUpAs: string;
  let asked: [string, string][];
  let agentRunning: boolean;
  let now: number;
  let svc: ReturnType<typeof companionsWith>;

  // the update's template is the test's own folder; its restart writes the status the companion would, its agent is asked
  // (when running) and the clock moves only as the update waits; no agent container: the host's git
  const copyTemplate = (dst: string): Effect.Effect<void> =>
    Effect.sync(() => {
      cpSync(src, dst, { recursive: true });
    });
  const make = (extra: CompanionsParts = {}): ReturnType<typeof companionsWith> =>
    companionsWith({
      ...extra,
      util: {
        now: Effect.sync(() => now),
        monotonic: Effect.sync(() => now),
        sleep: (s) =>
          Effect.sync(() => {
            now += s;
          }),
        ...extra.util,
      },
      build: { writeTemplate: copyTemplate, version: () => Effect.succeed('test'), ...extra.build },
      run: {
        inside: () => Effect.succeed(null),
        restart: (_cfg, comp) =>
          Effect.sync(() => {
            restarts.push(sh(co, 'rev-parse', 'HEAD'));
            const state = restarts.length === 1 ? comesUpAs : 'running';
            write(
              `${tmp}/agents/sara/workspace/.companion/${comp.name}/status.json`,
              JSON.stringify({ state, updated: now + 1, error: state === 'failed' ? 'boom' : '' }),
            );
            return true;
          }),
        askAgent: (_cfg, comp, files) =>
          Effect.sync(() => {
            if (agentRunning) asked.push([comp.name, files]);
            return agentRunning;
          }),
        ...extra.run,
      },
    });

  beforeEach(() => {
    [tmp, done] = tempDir();
    src = `${tmp}/companion`;
    write(`${src}/package.json`, DEPS_OLD);
    write(`${src}/src/main.ts`, 'console.log("hello");\n');
    cfg = resolve(undefined, { cluster__data: `${tmp}/data` });
    const sara = cfg.agents[0];
    if (!sara) throw new Error('no agent');
    sara.path = `${tmp}/agents/sara`;
    cfg.agents = [sara];
    const helper = companion('helper');
    cfg.companions = [helper];
    co = `${tmp}/agents/sara/workspace/companions/helper`;
    mkdirSync(`${cfg.data}/companions/helper`, { recursive: true });
    seed();
    restarts = [];
    comesUpAs = 'running';
    asked = [];
    agentRunning = true;
    now = 1_000_000;
    svc = make();
  });

  afterEach(() => {
    done();
  });

  function seed(branch = true): void {
    cpSync(src, co, { recursive: true });
    sh(co, 'init', '-q', '-b', 'main');
    sh(co, 'add', '-A');
    sh(co, 'commit', '-q', '-m', 'from agentlab seed');
    if (branch) sh(co, 'branch', 'template');
  }

  function agentCommits(path: string, text: string, message: string): void {
    write(`${co}/${path}`, text);
    sh(co, 'commit', '-q', '-am', message);
  }

  const updateAll = (dry: boolean, using = svc): Promise<Record<string, Result>> =>
    Effect.runPromise(using.template.updateAll(cfg, new Plan(dry, using.util)));

  async function runUpdate(): Promise<Result> {
    const r = (await updateAll(false))['helper'];
    if (!r) throw new Error('no result for helper');
    return r;
  }

  test('a Python checkout takes the TypeScript template whole, and its own changes go to its agent to port', async () => {
    rmSync(co, { recursive: true, force: true });
    write(`${co}/bot/prompts.py`, 'TOOL_CHOICE = 1\n');
    write(`${co}/README.md`, 'the Python companion\n');
    sh(co, 'init', '-q', '-b', 'main');
    sh(co, 'add', '-A');
    sh(co, 'commit', '-q', '-m', 'from agentlab seed');
    sh(co, 'branch', 'template');
    agentCommits('bot/prompts.py', 'TOOL_CHOICE = 1\nTREEMAP = 2\n', 'feat: the owner prompt');
    const own = sh(co, 'rev-parse', 'HEAD');
    const r = await runUpdate();
    expect(r.result).toBe('merged');
    expect(r.detail).toContain('moved to TypeScript');
    expect(r.python_changes).toMatch(/^[0-9a-f]{7}\.\.[0-9a-f]{7}$/);
    expect(treeBytes(co)).toEqual(treeBytes(src));
    expect(sh(co, 'status', '--porcelain')).toBe('');
    // a merge: the owner's Python commit stays in the history, for the agent to port from
    expect(sh(co, 'rev-parse', 'HEAD^1')).toBe(own);
    expect(asked).toEqual([['helper', 'bot/prompts.py']]);
    expect(restarts).toHaveLength(1);
    expect((await runUpdate()).result).toBe('up-to-date');
  });

  test("with its agent running, git runs in the agent's container on the paths it mounts", async () => {
    const workspace = `${tmp}/agents/sara/workspace`;
    const map = mountMap([
      { Source: `${tmp}/agents/sara/home`, Destination: '/home/agent' },
      { Source: workspace, Destination: '/workspace' },
    ]);
    const host = utilWith();
    const back = (v: string): string => (v.startsWith('/workspace') ? workspace + v.slice('/workspace'.length) : v);
    const execs: string[][] = [];
    // the fake container: its git is the host's here, run on the paths the container's map points back to
    svc = make({
      run: { inside: () => Effect.succeed({ container: 'agent-c1', map }) },
      util: {
        run: (cmd, opts) => {
          if (cmd[0] !== 'docker' || cmd[1] !== 'exec') return host.run(cmd, opts);
          execs.push(cmd);
          const env: Record<string, string> = {};
          let i = 4;
          for (; cmd[i] === '-e'; i += 2) {
            const [k = '', ...v] = (cmd[i + 1] ?? '').split('=');
            env[k] = back(v.join('='));
          }
          expect(cmd.slice(2, 4)).toEqual(['-u', `${lstatSync(co).uid}:${lstatSync(co).uid}`]);
          expect(cmd[i]).toBe('agent-c1');
          return host.run(cmd.slice(i + 1).map(back), { ...opts, env: { ...process.env, ...env } });
        },
      },
    });
    agentCommits('src/main.ts', 'console.log("hello from sara");\n', 'feat: greet');
    write(`${src}/package.json`, DEPS_NEW);
    expect((await updateAll(true))['helper']?.result).toBe('would-update');
    const r = await runUpdate();
    expect(r.result).toBe('merged');
    expect(readFileSync(`${co}/package.json`, 'utf8')).toContain('"@slack/bolt": "4.5.0"');
    expect(readFileSync(`${co}/src/main.ts`, 'utf8')).toBe('console.log("hello from sara");\n');
    expect(execs.length).toBeGreaterThan(0);
    for (const cmd of execs)
      expect(cmd.slice(cmd.indexOf('-C'), cmd.indexOf('-C') + 2)).toEqual(['-C', '/workspace/companions/helper']);
    // the template copy and index lived under the checkout's .git, which the container mounts, and are gone
    expect(readdirSync(`${co}/.git`).filter((n) => n.startsWith('agentlab-'))).toEqual([]);
    expect(sh(co, 'status', '--porcelain')).toBe('');
  });

  test("a checkout the host's git is too old for is skipped and says why", async () => {
    sh(co, 'config', 'extensions.agentlabnewer', 'true');
    sh(co, 'config', 'core.repositoryformatversion', '1'); // as the agent's newer git leaves it (relativeWorktrees)
    write(`${src}/package.json`, DEPS_NEW);
    const r = await runUpdate();
    expect(r.result).toBe('skipped');
    expect(r.detail).toContain("this host's git is too old for the checkout");
    expect(r.detail).toContain('agentlabnewer');
    expect(restarts).toEqual([]);
  });

  test('up to date is a no-op', async () => {
    const before = sh(co, 'rev-parse', 'HEAD');
    expect((await runUpdate()).result).toBe('up-to-date');
    expect(sh(co, 'rev-parse', 'HEAD')).toBe(before);
    expect(restarts).toEqual([]);
  });

  test("a clean merge keeps the agent's work and restarts", async () => {
    agentCommits('src/main.ts', 'console.log("hello from sara");\n', 'feat: greet');
    write(`${src}/package.json`, DEPS_NEW);
    quiet();
    const r = await runUpdate();
    expect(r.result).toBe('merged');
    expect(r.detail).toContain('restarted and running');
    // where its seconds went is in the log
    expect(
      OUT.messages.some((m) =>
        /^helper: template merge took \d+\.\ds \(git \d+\.\ds, restart \d+\.\ds, up \d+\.\ds\)$/.test(m),
      ),
    ).toBe(true);
    expect(readFileSync(`${co}/src/main.ts`, 'utf8')).toBe('console.log("hello from sara");\n');
    expect(readFileSync(`${co}/package.json`, 'utf8')).toContain('"@slack/bolt": "4.5.0"');
    const [subject = '', author, parents = ''] = sh(co, 'log', '-1', '--format=%s%n%an%n%P').split('\n');
    expect(subject).toStartWith('chore: merge agentlab template ');
    expect(author).toBe('agentlab');
    expect(parents.split(' ')).toHaveLength(2);
    expect(restarts).toHaveLength(1);
    expect((await runUpdate()).result).toBe('up-to-date');
  });

  test("an agent's change identical to the template merges cleanly", async () => {
    agentCommits('package.json', DEPS_OLD.replace('"zod": "4.1.0"', '"zod": "4.2.1"'), 'fix: zod');
    write(`${src}/package.json`, DEPS_NEW);
    const r = await runUpdate();
    expect(r.result).toBe('merged');
    expect(readFileSync(`${co}/package.json`, 'utf8')).toBe(DEPS_NEW);
  });

  test('a file with one shared and one own change still needs a person', async () => {
    agentCommits(
      'package.json',
      DEPS_OLD.replace('"zod": "4.1.0"', '"zod": "4.2.1"').replace('"jose": "6.0.0"', '"jose": "99"'),
      'fix: mine',
    );
    write(`${src}/package.json`, DEPS_NEW);
    const head = sh(co, 'rev-parse', 'HEAD');
    expect((await runUpdate()).result).toBe('conflict');
    expect(sh(co, 'rev-parse', 'HEAD')).toBe(head);
    expect(sh(co, 'status', '--porcelain')).toBe('');
  });

  test('a conflict is aborted and leaves the checkout byte-identical', async () => {
    agentCommits('src/main.ts', 'console.log("mine");\n', 'feat: mine');
    write(`${src}/src/main.ts`, 'console.log("theirs");\n');
    const head = sh(co, 'rev-parse', 'HEAD');
    const files = treeBytes(co);
    const r = await runUpdate();
    expect(r.result).toBe('conflict');
    expect(r.detail).toContain('src/main.ts');
    expect(sh(co, 'rev-parse', 'HEAD')).toBe(head);
    expect(treeBytes(co)).toEqual(files);
    expect(sh(co, 'status', '--porcelain')).toBe('');
    expect(restarts).toEqual([]);
    expect(sh(co, 'log', '-1', '--format=%s', 'template')).toContain('agentlab template test');
  });

  test('a conflict is handed to the agent once per template version', async () => {
    agentCommits('src/main.ts', 'console.log("mine");\n', 'feat: mine');
    write(`${src}/src/main.ts`, 'console.log("theirs");\n');
    const r = await runUpdate();
    expect(asked).toEqual([['helper', 'src/main.ts']]);
    expect(r.detail).toContain('its agent was asked to merge it (sara)');
    expect(r).not.toHaveProperty('files');
    await runUpdate();
    expect(asked).toHaveLength(1);
    write(`${src}/src/main.ts`, 'console.log("theirs, again");\n');
    await runUpdate();
    expect(asked).toHaveLength(2);
  });

  test('an agent that is down is asked on a later update', async () => {
    agentCommits('src/main.ts', 'console.log("mine");\n', 'feat: mine');
    write(`${src}/src/main.ts`, 'console.log("theirs");\n');
    agentRunning = false;
    expect((await runUpdate()).detail).not.toContain('asked');
    agentRunning = true;
    await runUpdate();
    expect(asked).toHaveLength(1);
  });

  test('uncommitted work is left alone', async () => {
    write(`${co}/src/main.ts`, 'console.log("half done");\n');
    write(`${src}/package.json`, DEPS_NEW);
    const r = await runUpdate();
    expect(r.result).toBe('skipped');
    expect(r.detail).toContain('uncommitted');
    expect(readFileSync(`${co}/src/main.ts`, 'utf8')).toBe('console.log("half done");\n');
    sh(co, 'commit', '-q', '-am', 'feat: done');
    expect((await runUpdate()).result).toBe('merged');
  });

  test('a companion that fails to start gets exactly that merge undone', async () => {
    agentCommits('src/main.ts', 'console.log("mine");\n', 'feat: mine');
    const mine = sh(co, 'rev-parse', 'HEAD');
    write(`${src}/package.json`, '{"dependencies": {"broken": "0"}}\n');
    comesUpAs = 'failed';
    const r = await runUpdate();
    expect(r.result).toBe('reverted');
    expect(r.detail).toContain('boom');
    expect(sh(co, 'rev-parse', 'HEAD')).toBe(mine);
    expect(restarts).toHaveLength(2);
  });

  test('a checkout from before the template branch gets one at the seed', async () => {
    rmSync(co, { recursive: true, force: true });
    seed(false);
    const seedCommit = sh(co, 'rev-list', '--max-parents=0', 'HEAD');
    agentCommits('src/main.ts', 'console.log("mine");\n', 'feat: mine');
    write(`${src}/package.json`, DEPS_NEW);
    expect((await runUpdate()).result).toBe('merged');
    expect(sh(co, 'rev-parse', 'template^')).toBe(seedCommit);
  });

  test('a dry run reports without writing', async () => {
    write(`${src}/package.json`, '{}\n');
    const refs = sh(co, 'for-each-ref');
    const objects = sh(co, 'count-objects', '-v');
    const r = (await updateAll(true))['helper'];
    expect(r?.result).toBe('would-update');
    expect(sh(co, 'for-each-ref')).toBe(refs);
    expect(sh(co, 'count-objects', '-v')).toBe(objects);
    expect(existsSync(statePath(cfg))).toBe(false);
  });

  test('results are recorded once, for status and the hub', async () => {
    write(`${src}/src/main.ts`, 'console.log("theirs");\n');
    agentCommits('src/main.ts', 'console.log("mine");\n', 'feat: mine');
    await runUpdate();
    const raw = readFileSync(statePath(cfg), 'utf8');
    const state = JSON.parse(raw) as Record<string, Result>;
    expect(raw).toBe(JSON.stringify(state, null, 2));
    expect(state['helper']?.result).toBe('conflict');
    expect(existsSync(`${cfg.data}/companions/helper/template.json`)).toBe(false);
    const lines = await Effect.runPromise(svc.state.summary(cfg));
    expect(lines.some((line) => line.startsWith('helper: template conflict'))).toBe(true);
  });

  test("an earlier record in state/ and a companion's copy are folded into the one record", async () => {
    const old = `${cfg.data}/state/companions-template.json`;
    const copy = `${cfg.data}/companions/helper/template.json`;
    write(old, '{"helper": {"result": "merged", "template_from": "a", "template_to": "b", "detail": ""}}\n');
    write(copy, '{"result": "merged"}\n');
    await Effect.runPromise(svc.state.foldRecords(cfg));
    expect(existsSync(old)).toBe(false);
    expect(existsSync(copy)).toBe(false);
    expect(JSON.parse(readFileSync(statePath(cfg), 'utf8'))).toHaveProperty('helper.result', 'merged');
  });

  test("a companion's folder that is a symlink loses nothing through it", async () => {
    // the companion's data folder is the agent's to change: root never follows a link planted there
    const elsewhere = `${tmp}/elsewhere`;
    replaceFile(`${cfg.data}/companions/helper`, elsewhere);
    symlinkSync(elsewhere, `${cfg.data}/companions/helper`);
    write(`${elsewhere}/template.json`, '{}\n');
    await runUpdate();
    expect(existsSync(`${elsewhere}/template.json`)).toBe(true);
  });

  test('a checkout reached through a link higher up is refused', async () => {
    const companions = `${tmp}/agents/sara/workspace/companions`;
    replaceFile(companions, `${tmp}/elsewhere`);
    symlinkSync(`${tmp}/elsewhere`, companions);
    const r = await runUpdate();
    expect(r.result).toBe('skipped');
    expect(r.detail).toContain('not a plain folder');
  });

  test("a scratch folder in the checkout's .git is written and removed through its open folder", async () => {
    const outside = `${tmp}/outside`;
    write(`${outside}/keep`, 'keep');
    const map = mountMap([{ Source: `${tmp}/agents/sara/workspace`, Destination: '/workspace' }]);
    const checkout = await Effect.runPromise(
      svc.checkouts.open(co, { container: 'agent-c1', map }, `${tmp}/agents/sara`),
    );
    const scratch = await Effect.runPromise(checkout.scratch('agentlab-test-'));
    expect(dirname(scratch.path)).toBe(`${co}/.git`);
    write(join(scratch.here, 'tree', 'a'), 'x');
    expect(readFileSync(join(scratch.path, 'tree', 'a'), 'utf8')).toBe('x');
    symlinkSync(outside, join(scratch.here, 'out'));
    await Effect.runPromise(scratch.own);
    await Effect.runPromise(scratch.drop);
    expect(readdirSync(`${co}/.git`).filter((n) => n.startsWith('agentlab-'))).toEqual([]);
    expect(readFileSync(`${outside}/keep`, 'utf8')).toBe('keep');
  });

  test('a scratch folder the agent swaps for a link before the template is written sends nothing outside', async () => {
    const outside = `${tmp}/outside`;
    mkdirSync(outside);
    const map = mountMap([{ Source: `${tmp}/agents/sara/workspace`, Destination: '/workspace' }]);
    // the agent owns .git: it removes the fresh folder and plants a link by its name
    const swapping = make({
      build: {
        writeTemplate: (dst) =>
          Effect.suspend(() => {
            const name = readdirSync(`${co}/.git`).find((n) => n.startsWith('agentlab-template-')) ?? '';
            rmdirSync(`${co}/.git/${name}`);
            symlinkSync(outside, `${co}/.git/${name}`);
            return copyTemplate(dst);
          }),
      },
    });
    const checkout = await Effect.runPromise(
      swapping.checkouts.open(co, { container: 'agent-c1', map }, `${tmp}/agents/sara`),
    );
    expect(Exit.isFailure(await Effect.runPromiseExit(checkout.snapshotTree()))).toBe(true);
    expect(readdirSync(outside)).toEqual([]);
  });

  test('a symlinked checkout is refused', async () => {
    const real = `${tmp}/elsewhere`;
    replaceFile(co, real);
    symlinkSync(real, co);
    const r = await runUpdate();
    expect(r.result).toBe('skipped');
    expect(r.detail).toContain('not a plain folder');
  });
});

describe('Reachable', () => {
  // people's folders sit under a root-only (700) data folder, so the checkout's owner can't walk to it
  let tmp: string;
  let done: () => void;
  let calls: string[][];

  beforeEach(() => {
    [tmp, done] = tempDir();
    calls = [];
  });

  afterEach(() => {
    done();
  });

  // root, with a `setpriv` that says whether the owner reaches the checkout; every command is kept in `calls`
  function fake(reaches: boolean, extra: CompanionsParts = {}): ReturnType<typeof companionsWith> {
    return companionsWith({
      ...extra,
      views: `${tmp}/views`,
      util: {
        isRoot: Effect.succeed(true),
        run: fakeRun((cmd) => [cmd[0] === 'setpriv' && !reaches ? 1 : 0, ''], calls),
        ...extra.util,
      },
    });
  }

  test('an owner who can reach the checkout uses it as it is', async () => {
    const { checkouts } = fake(true);
    const reach = (uid: number): Promise<string> =>
      Effect.runPromise(checkouts.reachable('/srv/x/checkout', uid, (where) => Effect.succeed(where)));
    expect(await reach(1000)).toBe('/srv/x/checkout');
    expect(calls.map((c) => c[0])).toEqual(['setpriv']);
    // root's own checkout: nothing to do
    expect(await reach(0)).toBe('/srv/x/checkout');
  });

  test('an owner who cannot gets a bind mount for the update, and it goes after', async () => {
    const { checkouts } = fake(false);
    const checkout = `${tmp}/people/p/a/workspace/companions/digest`;
    mkdirSync(checkout, { recursive: true });
    let where = '';
    const error = await failing(
      checkouts.reachable(checkout, 1000, (w) =>
        Effect.suspend(() => {
          where = w;
          expect(w).toStartWith(`${tmp}/views/checkout-`);
          expect(lstatSync(w).mode & 0o777).toBe(0o755);
          return Effect.fail(new Failed('the update failed')); // the view still goes
        }),
      ),
    );
    expect(error).toBeInstanceOf(Failed);
    // the checkout as opened, by its fd: a part swapped for a link since can't change what is mounted
    expect(calls[1]).toEqual(['mount', '--bind', expect.stringMatching(/^\/proc\/\d+\/fd\/\d+$/), where]);
    expect(calls[2]).toEqual(['umount', '--lazy', where]);
    expect(existsSync(where)).toBe(false);
  });

  test('a checkout reached through a link is never mounted', async () => {
    const { checkouts } = fake(false);
    mkdirSync(`${tmp}/elsewhere/digest`, { recursive: true });
    mkdirSync(`${tmp}/people/p/a/workspace`, { recursive: true });
    symlinkSync(`${tmp}/elsewhere`, `${tmp}/people/p/a/workspace/companions`);
    const checkout = `${tmp}/people/p/a/workspace/companions/digest`;
    const exit = await Effect.runPromiseExit(
      checkouts.reachable(checkout, 1000, (w) => Effect.succeed(w), `${tmp}/people/p/a`),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(calls.some((c) => c[0] === 'mount')).toBe(false);
  });

  test('the update runs git in the view, as the checkout owner', async () => {
    const cfg = resolve(undefined, { cluster__data: tmp });
    for (const a of cfg.agents) a.path = tmp; // the checkout is below its agent's folder
    const co = render.companionCheckout(cfg, companion('digest'));
    const view = `${tmp}/view`;
    for (const p of [co, view]) mkdirSync(`${p}/.git`, { recursive: true });
    const seen: [string, number][] = [];
    const gits: string[][] = [];
    const { template } = fake(true, {
      run: { inside: () => Effect.succeed(null) },
      checkouts: {
        reachable: ((path: string, uid: number, fn: (w: string) => Effect.Effect<unknown>) => {
          seen.push([path, uid]);
          return fn(view);
        }) as unknown as CompanionsCheckout['reachable'],
      },
      util: {
        run: (cmd) => {
          if (cmd.includes('git')) gits.push(cmd);
          return Effect.fail(new Failed('stop here'));
        },
      },
    });
    expect((await failing(template.updateOne(cfg, companion('digest')))).message).toContain('stop here');
    expect(seen).toEqual([[co, lstatSync(co).uid]]);
    expect(gits.length).toBeGreaterThan(0);
    for (const cmd of gits) expect(cmd.slice(cmd.indexOf('-C'), cmd.indexOf('-C') + 2)).toEqual(['-C', view]);
  });
});

describe('MountMap', () => {
  test("a host path reads as the container's through the deepest bind holding it", () => {
    const map = mountMap([
      { Source: '/opt/agents/sara/workspace/', Destination: '/workspace' },
      { Source: '/opt/agents/sara/workspace/companions/helper', Destination: '/helper' },
      { Type: 'volume', Name: 'x' },
    ]);
    expect(map('/opt/agents/sara/workspace/companions/leafy/.git')).toBe('/workspace/companions/leafy/.git');
    expect(map('/opt/agents/sara/workspace/companions/helper/src')).toBe('/helper/src');
    expect(map('/opt/agents/sara/workspace')).toBe('/workspace');
    expect(map('/opt/agents/sara/workspacex')).toBeNull();
    expect(mountMap('not mounts')('/opt')).toBeNull();
  });
});

describe('AskAgent', () => {
  // the agent's T3, which answers a chat start with `answer`
  const asking = (answer: unknown, seen: unknown[] = []): ReturnType<typeof companionsWith>['run'] =>
    companionsWith({
      deploy: {
        askT3: ((_cfg: Cluster, agent: { id: string }, spec: { path: string }, input: unknown) => {
          seen.push([agent.id, spec.path, input]);
          return Effect.succeed(answer);
        }) as unknown as StacksDeploy['askT3'],
      },
    }).run;

  test("the merge chat starts in the checkout, made a project, through the agent's Accounts app", async () => {
    const asked: unknown[] = [];
    const run = asking({ thread: 'T1' }, asked);
    expect(await Effect.runPromise(run.askAgent(resolve(), companion('leafy'), 'src/prompts.ts'))).toBe(true);
    expect(asked).toHaveLength(1);
    const [, path, input] = asked[0] as [string, string, Record<string, string>];
    expect(path).toBe(runtime.startChat.path);
    expect(input).toEqual({
      project: '/workspace/companions/leafy',
      projectTitle: 'leafy companion',
      title: 'Merge the leafy template update',
      prompt: mergeAsk('leafy', 'src/prompts.ts'),
    });
  });

  test("T3 refusing the chat is a warning in T3's words, and nobody counts as asked", async () => {
    quiet();
    const run = asking('T3 has no enabled provider with a known model');
    expect(await Effect.runPromise(run.askAgent(resolve(), companion('leafy'), 'src/prompts.ts'))).toBe(false);
    expect(OUT.warnings[0]).toEndWith(': T3 has no enabled provider with a known model');
  });

  test('a stopped agent is asked nothing and says nothing', async () => {
    quiet();
    const run = asking(deploy.T3.STOPPED);
    expect(await Effect.runPromise(run.askAgent(resolve(), companion('leafy'), 'src/prompts.ts'))).toBe(false);
    expect(OUT.warnings).toEqual([]);
  });

  test('porting the Python changes names them in the chat title', async () => {
    const asked: unknown[] = [];
    const run = asking({ thread: 'T2' }, asked);
    expect(await Effect.runPromise(run.askAgent(resolve(), companion('pepper'), 'src/prompts.ts', 'a change'))).toBe(
      true,
    );
    expect(asked[0]).toMatchObject([
      expect.anything(),
      expect.anything(),
      { title: "Port pepper's changes to TypeScript" },
    ]);
  });
});

describe('Seed', () => {
  test('a seeded checkout gets what the template update gets', async () => {
    const [tmp, done] = tempDir();
    try {
      const cfg = resolve(undefined, { cluster__data: tmp });
      const sara = cfg.agents[0];
      if (!sara) throw new Error('no agent');
      sara.path = `${tmp}/agents/sara`;
      const co = `${sara.path}/workspace/companions/helper`;
      mkdirSync(sara.path, { recursive: true }); // disks.ensure made it
      await Effect.runPromise(applying(fakeRun(() => undefined)).seedCompanion(cfg, companion('helper')));
      expect(existsSync(`${co}/package.json`)).toBe(true);
      expect(existsSync(`${co}/node_modules`)).toBe(false);
      expect(existsSync(`${co}/.git`)).toBe(false); // git init ran through run, mocked here
    } finally {
      done();
    }
  });

  test("never written through a link the agent put in the checkout's way", async () => {
    const [tmp, done] = tempDir();
    try {
      const cfg = resolve(undefined, { cluster__data: tmp });
      const sara = cfg.agents[0];
      if (!sara) throw new Error('no agent');
      sara.path = `${tmp}/agents/sara`;
      mkdirSync(`${sara.path}/workspace`, { recursive: true });
      mkdirSync(`${tmp}/outside`);
      symlinkSync(`${tmp}/outside`, `${sara.path}/workspace/companions`);
      const calls: string[][] = [];
      const seeding = Effect.runPromise(
        applying(fakeRun(() => undefined, calls)).seedCompanion(cfg, companion('helper')),
      );
      const failed = await seeding.then(
        () => null,
        (error: unknown) => error,
      );
      expect((failed as Error).message).toContain(`${sara.path}/workspace/companions is a symlink`);
      expect(readdirSync(`${tmp}/outside`)).toEqual([]);
      expect(calls).toEqual([]); // no git, no chown -R
    } finally {
      done();
    }
  });
});

// A checkout runs `bun test` with the template's bunfig.toml: every file it preloads has to come with it, or no test
// in the checkout can run.
describe('the template tree', () => {
  test('carries every file its bunfig.toml preloads', async () => {
    const [dst, done] = tempDir();
    try {
      await Effect.runPromise(companionsWith().build.writeTemplate(dst));
      const bunfig = readFileSync(join(dst, 'bunfig.toml'), 'utf8');
      const preloads = [...bunfig.matchAll(/^preload\s*=\s*\[([^\]]*)\]/gmu)].flatMap((m) =>
        [...(m[1] ?? '').matchAll(/"([^"]+)"/gu)].map((p) => p[1] ?? ''),
      );
      expect(preloads.length).toBeGreaterThan(0);
      for (const p of preloads) expect(existsSync(join(dst, p))).toBe(true);
      expect(existsSync(join(dst, 'scripts', 'test-watch.ts'))).toBe(true); // the guard's watch thread
    } finally {
      done();
    }
  });
});
