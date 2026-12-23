// Ported from cli/tests/test_updates.py: asking T3 what is in flight, the pull, waiting for busy agents, the state
// machines and the update record. The stacks' side (settling, redeploys, Coolify) is tests/agentctl/stacks/unit/settle.test.ts.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CHECKOUT, Failed, OUT, Plan, TimeoutExpired, type UtilApi } from '#agentctl/src/core/util.ts';
import * as machine from '#agentctl/src/core/utils/machine.ts';
import { IllegalStateError } from '#agentctl/src/core/utils/machine.ts';
import type { AgentCfg } from '#agentctl/src/core/config.ts';
import { deploy as stackFiles } from '#agentctl/src/features/stacks/index.ts';
import {
  CHECK_EVERY_S,
  STEP,
  statePath,
  type OnBusy,
  type Waited,
} from '#agentctl/src/features/updates/utils/update.ts';
import { applyWith } from '#tests/agentctl/support/applysteps.ts';
import { quiet, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith, type Answer } from '#tests/agentctl/support/layers.ts';
import { cluster, failure, failureOf, Stack } from '#tests/agentctl/support/update-stack.ts';
import { stacksOver, updatesWith } from '#tests/agentctl/support/update-parts.ts';

afterEach(() => {
  stackFiles.DEPLOYED.clear();
  quiet();
});

describe('AskT3', () => {
  // the host asks the agent's Accounts app (curl in its container); it never opens the agent's database
  const cfg = cluster();
  const sara = cfg.agents[0] as AgentCfg;
  let calls: string[][];

  // the Accounts app's answer: its body and status, as curl prints them
  const said = (body: unknown, status = 200): string => `${JSON.stringify(body)}\n${status}`;

  async function ask(
    opts: { running?: boolean; rc?: number; out?: string; timeout?: boolean } = {},
  ): Promise<[boolean, unknown]> {
    const { running = true, rc = 0, out = '', timeout = false } = opts;
    calls = [];
    const answered = fakeRun((cmd): Answer => {
      if (cmd[0] === 'docker' && cmd[1] === 'ps') return [0, running ? 'c1' : ''];
      return [rc, out];
    }, calls);
    const util = utilWith({
      run: (cmd, runOpts) =>
        timeout && cmd[1] !== 'ps'
          ? Effect.fail(new TimeoutExpired(`${cmd.join(' ')} timed out after 60 s`))
          : answered(cmd, runOpts),
    });
    const { command } = updatesWith({ util, deploy: stacksOver(util).deploy });
    const busy = await Effect.runPromise(stacksOver(util).deploy.agentBusy(cfg, sara));
    return [busy, await Effect.runPromise(command.inflight(cfg, sara))];
  }

  test('asks the running container as the agent, of its Accounts app on loopback', async () => {
    expect(await ask({ out: said({ busy: true }) })).toEqual([true, []]);
    expect(calls[1]?.slice(0, 6)).toEqual(['docker', 'exec', '-i', '-u', 'agent', 'c1']);
    expect(calls[1]?.at(-1)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/t3\/busy$/);
    expect(calls[3]?.at(-1)).toEndWith('/api/t3/inflight');
    expect(calls[0]).toContain('label=com.docker.compose.service=agent');
    expect(await ask({ out: said({ busy: false }) })).toEqual([false, []]);
    expect(
      (
        await ask({
          out: said({
            runs: [
              ['r1', 't1'],
              ['r2', 't1'],
            ],
          }),
        })
      )[1],
    ).toEqual([
      ['r1', 't1'],
      ['r2', 't1'],
    ]);
  });

  test("the agent's key goes in on stdin, never in the command line", async () => {
    await ask({ out: said({ busy: false }) });
    expect(calls[1]?.join(' ')).not.toContain('x-agent-key');
  });

  test('a stopped agent has nothing in progress', async () => {
    expect(await ask({ running: false })).toEqual([false, []]);
    expect(calls).toHaveLength(2); // no exec
  });

  test('no answer counts as busy, with nothing known in flight', async () => {
    expect(await ask({ rc: 7, out: 'curl: (7) Failed to connect' })).toEqual([true, []]);
    expect(await ask({ rc: 126, out: 'OCI runtime exec failed' })).toEqual([true, []]);
    expect(await ask({ out: said({ error: 'T3 could not be reached' }, 503) })).toEqual([true, []]);
    expect(await ask({ out: 'Traceback ...' })).toEqual([true, []]);
    expect(await ask({ out: said({ busy: 1 }) })).toEqual([true, []]);
    expect(await ask({ out: said({ runs: [['r1']] }) })).toEqual([true, []]);
    expect(await ask({ timeout: true })).toEqual([true, []]);
  });
});

describe('Pull', () => {
  // git through a fake: `answers` by subcommand, [rc, out]; the subcommands run, in `calls`
  function fakeGit(answers: Record<string, [number, string]>, heads: string[] = []) {
    const calls: string[] = [];
    const run = fakeRun((cmd): Answer => {
      if (cmd.includes('rev-parse') && cmd.includes('--short')) {
        calls.push('rev-parse');
        return [0, heads.shift() ?? ''];
      }
      const sub = cmd[3] ?? '';
      calls.push(sub);
      return answers[sub] ?? [0, ''];
    });
    return { calls, command: updatesWith({ util: { run } }).command };
  }

  const pulling = (command: ReturnType<typeof updatesWith>['command']) => command.pull('main');

  test('fast-forwards', async () => {
    const { calls, command } = fakeGit({}, ['aaa', 'bbb']);
    expect(await Effect.runPromise(pulling(command))).toEqual(['aaa', 'bbb']);
    expect(calls.at(-2)).toBe('merge');
  });

  test("the checkout's commit is read with only its own folder safe, so a caller who is not root can read it", async () => {
    const asked: string[][] = [];
    const { command } = updatesWith({ util: { run: fakeRun(() => [0, 'aaa\n'], asked) } });
    expect(await Effect.runPromise(command.head)).toBe('aaa');
    expect(asked).toEqual([
      ['git', '-c', `safe.directory=${CHECKOUT}`, '-C', CHECKOUT, 'rev-parse', '--short', 'HEAD'],
    ]);
  });

  // A clone whose origin has since committed `fixed` to render.ts, and `localChange` uncommitted in it; git runs
  // there instead of the checkout.
  function checkout(localChange: string): [ReturnType<typeof updatesWith>['command'], string, () => void] {
    const [tmp, done] = tempDir();
    const origin = `${tmp}/origin`;
    const clone = `${tmp}/clone`;
    const me = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
    const git = (cwd: string, ...args: string[]): void => {
      const p = Bun.spawnSync(['git', '-C', cwd, ...me, ...args], { stdout: 'pipe', stderr: 'pipe' });
      if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    };
    mkdirSync(origin);
    git(origin, 'init', '-q', '-b', 'main');
    writeFileSync(`${origin}/render.ts`, 'old\n');
    git(origin, 'add', '-A');
    git(origin, 'commit', '-qm', 'one');
    git(tmp, 'clone', '-q', origin, clone);
    writeFileSync(`${origin}/render.ts`, 'fixed\n');
    git(origin, 'commit', '-qam', 'the fix');
    writeFileSync(`${clone}/render.ts`, localChange);
    const host: UtilApi = utilWith();
    const run: UtilApi['run'] = (cmd, opts) =>
      host.run(
        cmd.map((part) => (part === CHECKOUT ? clone : part)),
        opts,
      );
    return [updatesWith({ util: { run } }).command, clone, done];
  }

  test('a local hotfix upstream now carries is dropped, and the pull goes on', async () => {
    const [command, clone, done] = checkout('fixed\n');
    try {
      quiet();
      const [before, after] = await Effect.runPromise(pulling(command));
      expect(before).not.toBe(after);
      expect(OUT.messages.join('\n')).toContain('dropped local changes origin/main already has: render.ts');
      expect(readFileSync(`${clone}/render.ts`, 'utf8')).toBe('fixed\n');
    } finally {
      done();
    }
  });

  test('refuses local changes upstream does not have, and names both ways out', async () => {
    const [command, clone, done] = checkout('mine\n');
    try {
      const message = await failureOf(pulling(command));
      expect(message).toContain('local changes origin/main does not have (render.ts)');
      expect(message).toContain(`git -C ${CHECKOUT} checkout -- render.ts`);
      expect(readFileSync(`${clone}/render.ts`, 'utf8')).toBe('mine\n'); // never overwritten
    } finally {
      done();
    }
  });

  test('refuses a diverged branch', async () => {
    const { calls, command } = fakeGit({ 'merge-base': [1, ''] }, ['aaa']);
    expect(await failureOf(pulling(command))).toContain('cannot fast-forward');
    expect(calls).not.toContain('merge');
  });

  test('refuses a copy that is not a checkout', async () => {
    const { command } = fakeGit({ 'rev-parse': [128, 'not a git repository'] });
    expect(await failureOf(pulling(command))).toContain('not a git checkout');
  });
});

describe('Waiting', () => {
  let s: Stack;
  let done: () => void;
  let deployed: string[];
  let now: number;
  let slept: number[];
  let ticks: (n: number) => void;

  beforeEach(() => {
    let d: string;
    [d, done] = tempDir();
    deployed = [];
    slept = [];
    now = 1_000_000;
    ticks = () => undefined;
    s = new Stack(d, {
      sleep: (x) =>
        Effect.sync(() => {
          slept.push(x);
          now += x;
          ticks(slept.length);
        }),
      now: Effect.sync(() => now),
    });
  });
  afterEach(() => {
    done();
  });

  // the update's command over the host: the stack's deploys are noted, not made
  const command = () =>
    s.updates({
      deploy: {
        deploy: (_cfg, stack) =>
          Effect.sync(() => {
            deployed.push(stack);
            return true;
          }),
        isolate: () => Effect.void,
      },
      apply: { bridgedSeeds: applyWith(s.util).keys.bridgedSeeds },
    }).command;

  // The wait loop; `tick(n)` runs at each 5-minute check.
  function wait(onBusy: OnBusy, tick: (n: number) => void = () => undefined, hours = 4): Promise<Waited> {
    ticks = tick;
    return Effect.runPromise(command().waitForAgents(s.cfg, new Plan(false, s.util), hours, onBusy));
  }

  test('idle agents go at once, and busy ones as soon as they are idle', async () => {
    s.runs(s.sara, [['r1', 't1', 'completed']]);
    s.runs(s.omar, [['r2', 't2', 'running']]);
    const got = await wait('defer', (n) => {
      if (n === 3) s.setStatus(s.omar, 'completed');
    });
    expect(got.updated).toEqual(['sara', 'omar']);
    expect(deployed).toEqual(['agentlab-agent-sara', 'agentlab-agent-omar']);
    expect(got.deferred).toEqual([]);
  });

  test('still busy at the end is deferred', async () => {
    s.runs(s.sara, []);
    s.runs(s.omar, [['r2', 't2', 'running']]);
    expect(await wait('defer')).toEqual({ updated: ['sara'], deferred: ['omar'], resumed: {} });
    expect(now - 1_000_000).toBeGreaterThanOrEqual(4 * 3600);
    expect(deployed).not.toContain('agentlab-agent-omar');
  });

  test('resume restarts, and leaves the cut-off turns to T3', async () => {
    s.runs(s.sara, []);
    s.runs(s.omar, [
      ['r1', 't1', 'running'],
      ['r2', 't2', 'running'],
      ['r3', 't3', 'completed'],
      ['r4', 't1', 'running'],
    ]);
    expect(await wait('resume')).toEqual({ updated: ['sara', 'omar'], deferred: [], resumed: { omar: ['t1', 't2'] } });
    expect(deployed).toEqual(['agentlab-agent-sara', 'agentlab-agent-omar']);
  });

  test('resume now does not wait', async () => {
    s.runs(s.sara, []);
    s.runs(s.omar, [['r2', 't2', 'running']]);
    const got = await wait('resume', undefined, 0);
    expect([got.updated, got.deferred, slept]).toEqual([['sara', 'omar'], [], []]);
  });

  test('each agent leaves pending once', async () => {
    s.runs(s.sara, []);
    s.runs(s.omar, [['r2', 't2', 'running']]);
    const real = machine.moveTo;
    const moves: [unknown, unknown][] = [];
    spyOn(machine, 'moveTo').mockImplementation((m, state, to) => {
      moves.push([state, to]);
      return real(m, state, to);
    });
    await wait('defer');
    expect(moves).toEqual([
      ['pending', 'updated'],
      ['pending', 'deferred'],
    ]);
  });

  test('a step once taken is final', () => {
    for (const [old, to] of [
      ['updated', 'deferred'],
      ['deferred', 'resumed'],
      ['resumed', 'updated'],
      ['pending', 'pending'],
    ] as const) {
      expect(() => machine.moveTo(STEP, old, to)).toThrow(IllegalStateError);
    }
    expect(() => machine.stateOf(STEP, 'waiting')).toThrow(IllegalStateError);
    // every state a move leads to is named
    const unnamed: Record<string, string[]> = { a: ['b'] };
    expect(() => machine.machine('x', unnamed)).toThrow(IllegalStateError);
  });

  test('a stack apply deployed is not deployed again', async () => {
    stackFiles.DEPLOYED.add('agentlab-agent-sara');
    s.runs(s.sara, []);
    s.runs(s.omar, []);
    expect((await wait('defer')).updated).toEqual(['omar']);
    expect(deployed).toEqual(['agentlab-agent-omar']);
  });

  test('the check interval is five minutes', () => {
    expect(CHECK_EVERY_S).toBe(300);
  });
});

describe('MachineTable', () => {
  // The Machine behaviour table, the same in host, cli and companion tests and tests/web/shared/unit/utils/machine.test.ts:
  // [state, new, what moveTo returns, or the IllegalStateError it raises ('' for any message)]
  const MOVES = { idle: ['running'], running: ['done', 'idle'], done: [] };
  const TABLE: [string, 'idle' | 'running' | 'done', string | null, string | null][] = [
    ['idle', 'running', 'running', null],
    ['running', 'idle', 'idle', null],
    ['idle', 'done', null, 'job: idle -> done'],
    ['done', 'running', null, 'job: done -> running'],
    ['lost', 'idle', null, ''],
  ];

  test('the machine behaviour table', () => {
    const m = machine.machine<'idle' | 'running' | 'done'>('job', MOVES as Record<'idle' | 'running' | 'done', []>);
    for (const [state, to, returns, error] of TABLE) {
      if (error === null) {
        expect(machine.moveTo(m, state, to)).toBe(returns as 'idle');
      } else {
        const message = failure(() => machine.moveTo(m, state, to));
        if (error) expect(message).toBe(error);
      }
    }
  });
});

describe('Record', () => {
  test('the last run is kept for status and doctor', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = cluster(d);
      const { command } = updatesWith();
      await Effect.runPromise(command.record(cfg, { scheduled: true, result: 'deferred', agents_deferred: ['omar'] }));
      const last = await Effect.runPromise(command.last(cfg));
      expect([last.result, last.agents_deferred]).toEqual(['deferred', ['omar']]);
      const raw = readFileSync(statePath(cfg), 'utf8');
      expect(raw).toBe(JSON.stringify(JSON.parse(raw), null, 2));
      expect(last.at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
    } finally {
      done();
    }
  });
});

describe('Update', () => {
  test('an update runs its apply without the in-place reload, then reloads itself', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = cluster(d);
      const applies: boolean[] = [];
      let reloads = 0;
      const host = new Stack(d, {
        needRoot: () => Effect.void,
        run: fakeRun((cmd): Answer => (cmd[1] === 'rev-parse' ? [0, 'abc'] : undefined)),
      });
      mkdirSync(join(d, 'releases', 'current'), { recursive: true }); // the release the apply key reads the code of
      const { command } = host.updates({
        releases: join(d, 'releases'),
        apply: {
          apply: (_cfg, _path, _dry, _stack, _build, _only, _force, inPlace) =>
            Effect.sync(() => {
              applies.push(inPlace ?? true);
              return { changed_files: [], companion_templates: {}, conversions: [] };
            }),
          bridgedSeeds: () => Effect.void,
        },
        reload: {
          reload: () =>
            Effect.suspend(() => {
              reloads += 1;
              return Effect.fail(new Failed('stop after reload')); // it restarts the host units by their code key, once
            }),
        },
        treehash: { hashTree: () => Effect.succeed('k') },
        images: { stale: () => Effect.succeed([]), ids: () => Effect.succeed([]), pull: () => Effect.void },
        pins: { pruneRolledBack: () => Effect.void },
        rollout: { build: () => Effect.succeed([]) },
        safe: { rollbackTarget: () => Effect.succeed(null) },
        install: { basePackages: () => Effect.void },
        storagegc: {
          guard: () => Effect.void,
          growth: () => Effect.succeed(0),
          clean: () => Effect.succeed({ images: [], volumes: [], build_cache: 0, freed: 0 }),
        },
      });
      await Effect.runPromise(command.runUpdate(cfg, '/dev/null', { pulled: true })).catch(() => undefined);
      expect(applies).toEqual([false]);
      expect(reloads).toBe(1);
    } finally {
      done();
    }
  });

  test('an agent left unreloaded fails the update after everything else finished, naming the agent and its restart', async () => {
    const [d, done] = tempDir();
    try {
      const cfg = cluster(d);
      const reloaded = { host: [], restarted: ['hub'], recorded: [], containers: [] };
      const stuck = {
        job: 'agent-omar',
        agent: 'omar',
        container: 'c-omar',
        why: 'agent-worker would not stop (no answer from supervisorctl in 120 s)',
      };
      const host = new Stack(d, {
        needRoot: () => Effect.void,
        run: fakeRun((cmd): Answer => (cmd[1] === 'rev-parse' ? [0, 'abc'] : undefined)),
      });
      mkdirSync(join(d, 'releases', 'current'), { recursive: true });
      let companions = 0;
      const { command } = host.updates({
        releases: join(d, 'releases'),
        apply: {
          apply: () => Effect.succeed({ changed_files: [], companion_templates: {}, conversions: [] }),
          bridgedSeeds: () => Effect.void,
        },
        reload: { reload: () => Effect.succeed({ ...reloaded, stuck: [stuck] }) },
        template: {
          updateAll: () =>
            Effect.sync(() => {
              companions += 1; // the update went on after the agent was left
              return {};
            }),
        },
        health: { state: () => Effect.succeed(['healthy', '']) },
        index: { survey: () => Effect.succeed([]) },
        treehash: { hashTree: () => Effect.succeed('k') },
        images: { stale: () => Effect.succeed([]), ids: () => Effect.succeed([]), pull: () => Effect.void },
        pins: { pruneRolledBack: () => Effect.void },
        rollout: { build: () => Effect.succeed([]) },
        safe: {
          rollbackTarget: () => Effect.succeed(null),
          servicesDown: () => Effect.succeed(''),
          markGood: Effect.succeed(''),
        },
        install: { basePackages: () => Effect.void },
        storagegc: {
          guard: () => Effect.void,
          growth: () => Effect.succeed(0),
          clean: () => Effect.succeed({ images: [], volumes: [], build_cache: 0, freed: 0 }),
        },
      });
      const message = await failureOf(command.runUpdate(cfg, '/dev/null', { pulled: true }));
      expect(companions).toBe(1);
      expect(message).toContain('everything else was updated');
      expect(message).toContain('agent omar: agent-worker would not stop');
      expect(message).toContain('docker restart c-omar');
      expect(message).toContain('agentctl update --resume` retries just it');
      const record = JSON.parse(readFileSync(join(d, 'state', 'update.json'), 'utf8')) as Record<string, unknown>;
      expect(record['result']).toBe('failed');
      expect(record['agents_stuck']).toEqual([stuck]);
    } finally {
      done();
    }
  });
});
