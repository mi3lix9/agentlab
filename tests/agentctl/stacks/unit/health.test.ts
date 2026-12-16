// Ported from cli/tests/test_health.py: agent readiness, doctor's health and core checks, and companion stacks: the
// stacks' services over a fake Docker.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdirSync, writeFileSync } from 'node:fs';
import * as config from '#agentctl/src/core/config.ts';
import { Failed, OUT, Plan } from '#agentctl/src/core/util.ts';
import { Checks, deploy as stackFiles, type Check } from '#agentctl/src/features/stacks/index.ts';
import { MISSING_GRACE_S } from '#agentctl/src/features/stacks/utils/health.ts';
import { at, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';
import { stacksOver } from '#tests/agentctl/support/stacks.ts';

// the output that is collected, not printed, from the first test on (a file run first leaves it as it found it)
beforeEach(() => {
  quiet();
});

afterEach(() => {
  quiet();
});

function stateJson(status = 'running', healthStatus: string | null = 'healthy', output = '', exitCode = 0): string {
  const st: Record<string, unknown> = { Status: status, ExitCode: exitCode };
  if (healthStatus) st['Health'] = { Status: healthStatus, Log: output ? [{ Output: output }] : [] };
  return JSON.stringify(st);
}

// The stacks' services over a fake Docker: `docker ps` lists agents' containers as `c-<stack>` (core's as `c-<service>`),
// `docker inspect` answers `inspect(<container>)`.
function docker(
  inspect: (id: string) => string,
  ids: (stack: string) => string[] = (s) => [`c-${s}`],
  util: Parameters<typeof utilWith>[0] = {},
) {
  return stacksOver(
    utilWith({
      run: fakeRun((cmd) => {
        if (cmd[1] === 'ps') {
          const filter = (name: string): string =>
            cmd.find((c) => c.startsWith(`label=com.docker.compose.${name}=`))?.split('=')[2] ?? '';
          const stack = filter('project');
          const service = filter('service');
          return [0, (stack.startsWith('agentlab-agent-') || !service ? ids(stack) : [`c-${service}`]).join('\n')];
        }
        if (cmd[1] === 'inspect') return [0, inspect(cmd.at(-1) ?? '')];
        return undefined;
      }),
      ...util,
    }),
  );
}

describe('State', () => {
  const cfg = resolve();
  const sara = cfg.agents[0] as config.AgentCfg;
  const state = (ids: string[], inspect = ''): [string, string] => {
    const { health } = docker(
      () => inspect,
      () => ids,
    );
    return Effect.runSync(health.state(cfg, sara));
  };

  test('healthy, starting, unhealthy', () => {
    expect(state(['c1'], stateJson())).toEqual(['healthy', '']);
    expect(state(['c1'], stateJson('running', 'starting'))[0]).toBe('starting');
    expect(state(['c1'], stateJson('running', 'unhealthy', 'curl: (7) Failed to connect\n'))).toEqual([
      'unhealthy',
      'curl: (7) Failed to connect',
    ]);
  });

  test('created during a rollout is starting', () => {
    expect(state(['c1'], stateJson('created', null))[0]).toBe('starting');
    expect(state(['c1'], stateJson('restarting', null))[0]).toBe('starting');
    const failed = '{"Status": "created", "ExitCode": 0, "Error": "port is already allocated"}';
    expect(state(['c1'], failed)).toEqual(['exited', 'port is already allocated']);
  });

  test('exited and missing', () => {
    expect(state(['c1'], stateJson('exited', 'healthy', '', 137))).toEqual(['exited', 'exited (exit 137)']);
    expect(state([])).toEqual(['missing', 'no container']);
  });
});

describe('WaitReady', () => {
  type Poll = Record<string, string>; // agent id -> its `docker inspect` State, or '' for no container
  const healthy = stateJson();
  const starting = stateJson('running', 'starting', 'still installing');
  const unhealthy = stateJson('running', 'unhealthy', 'T3 not answering yet');

  // One poll per entry of `sequence` (the last repeats); [seconds waited, what it said, its error or ''].
  async function poll(sequence: Poll[], timeoutS: number): Promise<[number, string, string]> {
    let now = 0;
    let at = 0;
    const current = (): Poll => sequence[Math.min(at, sequence.length - 1)] ?? {};
    const { health } = docker(
      (cid) => current()[cid.replace('c-agentlab-agent-', '')] ?? '',
      (stack) => (current()[stack.replace('agentlab-agent-', '')] ? [`c-${stack}`] : []),
      {
        sleep: (s) =>
          Effect.sync(() => {
            now += s;
            at++;
          }),
        now: Effect.sync(() => now),
      },
    );
    try {
      await Effect.runPromise(health.waitReady(resolve(), timeoutS));
    } catch (error) {
      if (!(error instanceof Failed)) throw error;
      return [now, OUT.messages.join(' | '), error.message];
    }
    return [now, OUT.messages.join(' | '), ''];
  }

  async function wait(sequence: Poll[]): Promise<string> {
    const [, said, error] = await poll(sequence, 600);
    expect(error).toBe('');
    return said;
  }

  async function fails(sequence: Poll[], timeoutS = 600): Promise<[number, string]> {
    const [now, , error] = await poll(sequence, timeoutS);
    expect(error).not.toBe('');
    return [now, error];
  }

  test('returns once everyone answers', async () => {
    const start = { sara: starting, omar: healthy };
    const out = await wait([start, start, { sara: healthy, omar: healthy }]);
    expect(out).toContain('waiting for sara');
  });

  test('a slow first start that looks unhealthy still gets its time', async () => {
    const slow = { sara: unhealthy, omar: healthy };
    await wait([slow, slow, { sara: healthy, omar: healthy }]);
  });

  test('names the agent that never comes up', async () => {
    const [, message] = await fails([{ sara: starting, omar: healthy }], 60);
    expect(message).toContain('sara: starting (still installing)');
    expect(message).not.toContain('omar');
  });

  test('a container missing mid-rollout gets time to appear', async () => {
    const gone = { sara: '', omar: healthy };
    const back = { sara: stateJson('created', null), omar: healthy };
    await wait([gone, gone, back, { sara: healthy, omar: healthy }]);
  });

  test('a container that never appears fails after the grace', async () => {
    const [now, message] = await fails([{ sara: '', omar: healthy }]);
    expect(now).toBeGreaterThanOrEqual(MISSING_GRACE_S);
    expect(message).not.toContain('restart');
  });

  test('a gone container fails at once', async () => {
    const [now, message] = await fails([{ sara: stateJson('exited', null, '', 1), omar: healthy }]);
    expect(now).toBe(0);
    expect(message).toContain('sara: exited');
  });
});

describe('DoctorCheck', () => {
  const checks = (states: Record<string, string>): Record<string, Check> => {
    const { health } = docker((cid) => states[cid.replace('c-agentlab-agent-', '')] ?? '');
    const c = new Checks();
    Effect.runSync(health.checks(resolve(), c));
    return Object.fromEntries(c.items.map((i) => [i.id, i]));
  };

  test('ok, warning, error', () => {
    const items = checks({
      sara: stateJson('running', 'starting'),
      omar: stateJson('running', 'unhealthy', 'T3 not answering'),
    });
    expect(items['agent-health-sara']?.severity).toBe('warning');
    expect(items['agent-health-sara']?.message).toContain('still starting');
    expect(items['agent-health-omar']?.severity).toBe('error');
    expect(items['agent-health-omar']?.message).toContain('T3 not answering');
    expect(checks({ sara: stateJson(), omar: stateJson() })['agent-health-sara']?.ok).toBe(true);
  });
});

describe('CoreChecks', () => {
  const checks = (states: Record<string, string>): Record<string, Check> => {
    const { health } = docker((cid) => states[cid] ?? stateJson('running', null));
    const c = new Checks();
    Effect.runSync(health.coreChecks(resolve(), c));
    return Object.fromEntries(c.items.map((i) => [i.id, i]));
  };

  test("a created edge is an error with Docker's reason", () => {
    const items = checks({
      'c-edge': JSON.stringify({
        Status: 'created',
        ExitCode: 0,
        Error: 'Bind for 0.0.0.0:80 failed: port is already allocated',
      }),
    });
    expect(items['core-edge']?.severity).toBe('error');
    expect(items['core-edge']?.message).toContain('port is already allocated');
    expect(items['core-gate']?.ok).toBe(true);
  });

  test('running and healthy are ok, starting is a warning', () => {
    const items = checks({
      'c-gate': stateJson('running', 'healthy'),
      'c-hub': stateJson('running', 'starting'),
    });
    expect(items['core-gate']?.ok).toBe(true);
    expect(items['core-hub']?.severity).toBe('warning');
    expect(items['docket-docket']?.ok).toBe(true);
  });

  test('an unhealthy edge is an error, a healthy one ok', () => {
    expect(checks({ 'c-edge': stateJson('running', 'unhealthy') })['core-edge']?.severity).toBe('error');
    expect(checks({ 'c-edge': stateJson('running', 'healthy') })['core-edge']?.ok).toBe(true);
  });

  test("state reads Docker's error for a container that never started", () => {
    const st =
      '{"Status": "created", "Running": false, "Restarting": false, "ExitCode": 0, "Error": "port is already allocated"}';
    const { health } = docker(() => st);
    expect(Effect.runSync(health.coreState(resolve(), 'edge'))).toEqual(['created', 'port is already allocated']);
  });
});

describe('NetworkWait', () => {
  test('only Coolify agents wait for their own address', () => {
    const { render } = stacksOver(utilWith({ run: fakeRun(() => undefined) }));
    for (const [mode, expectWait] of [
      ['compose', false],
      ['coolify', true],
    ] as const) {
      const cfg = resolve();
      cfg.deploy = mode;
      const sara = cfg.agents[0] as config.AgentCfg;
      const env = at(Effect.runSync(render.agent(cfg, sara)), 'services', 'agent', 'environment') as Record<
        string,
        string
      >;
      expect(env['AGENTLAB_WAIT_NETWORK']).toBe(expectWait ? config.agentIp(sara) : '');
    }
  });
});

describe('PromptIsolation', () => {
  test('it isolates the agent right after it settles', async () => {
    const [tmp, done] = tempDir();
    const stack = 'agentlab-agent-sara';
    try {
      const cfg = resolve(undefined, { cluster__data: tmp });
      const text =
        '# agentlab-agent-sara.\nservices:\n  agent:\n    image: agentlab/agent:latest\n    labels:\n      agentlab.rendered: "abc123"\n';
      mkdirSync(stackFiles.stackFolder(cfg, stack), { recursive: true });
      writeFileSync(stackFiles.composeFile(cfg, stack), text);
      const calls: string[][] = [];
      const util = utilWith({
        run: fakeRun((cmd) => {
          if (cmd[1] === 'ps' && cmd.includes('--format')) return [0, 'agent-x\trunning\tUp\tagent\tabc123'];
          if (cmd[1] === 'ps') return [0, 'c1'];
          if (cmd[1] === 'inspect' && cmd[3]?.includes('.Config.Image')) return [0, 'agentlab/agent:latest\tnew'];
          if (cmd[1] === 'inspect') return [0, `running ${JSON.stringify({ [`agentlab-sara`]: {}, extra: {} })}`];
          if (cmd[1] === 'image' && cmd[3] === '-f') return [0, 'new'];
          return undefined;
        }, calls),
        sleep: () => Effect.void,
      });
      const { deploy } = stacksOver(util);
      await Effect.runPromise(deploy.deploy(cfg, stack, 'agent', 'sara', new Plan(false, util)));
      // what each docker call was for: the deploy, the settle looking at the stack's rows, the isolation's networks
      const steps = calls
        .map((cmd) => {
          if (cmd[1] === 'compose') return 'deploy';
          if (cmd[1] === 'ps' && cmd.includes('--format')) return 'settle';
          if (cmd[1] === 'inspect' && cmd[3]?.includes('NetworkSettings')) return 'isolate';
          if (cmd[1] === 'network' && cmd[2] === 'disconnect') return `disconnect ${cmd[3] ?? ''}`;
          return '';
        })
        .filter(Boolean);
      expect(steps.at(0)).toBe('deploy');
      expect(steps.lastIndexOf('settle')).toBeLessThan(steps.indexOf('isolate'));
      expect(steps.at(-1)).toBe('disconnect extra');
    } finally {
      stackFiles.DEPLOYED.delete(stack);
      done();
    }
  });
});
