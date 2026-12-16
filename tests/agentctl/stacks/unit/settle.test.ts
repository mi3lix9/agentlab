// [updates] in the config, image redeploys, settling a deploy and Coolify's deployments: the stacks' services over a fake
// host (ported from cli/tests/test_updates.py).
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { writeFileSync } from 'node:fs';
import type * as config from '#agentctl/src/core/config.ts';
import { OUT, Plan } from '#agentctl/src/core/util.ts';
import {
  coolify as coolifyNames,
  deploy as stackFiles,
  render as renderNames,
  type CoolifyApi,
  type StackKind,
} from '#agentctl/src/features/stacks/index.ts';
import { at, quiet, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';
import { cluster, failure, failureOf, Stack } from '#tests/agentctl/support/update-stack.ts';
import { stacksOver } from '#tests/agentctl/support/stacks.ts';

afterEach(() => {
  stackFiles.DEPLOYED.clear();
  quiet();
});

describe('Config', () => {
  test('defaults and the agent env', () => {
    const cfg = cluster();
    expect(cfg.updates.agentlab).toBe('off');
    expect(cfg.updates.on_busy).toBe('defer');
    const { render } = stacksOver(utilWith());
    const env = at(
      Effect.runSync(render.agent(cfg, cfg.agents[0] as config.AgentCfg)),
      'services',
      'agent',
      'environment',
    ) as Record<string, string>;
    expect([env['AGENTLAB_UPDATE_HOURS'], env['AGENTLAB_UPDATE_WAIT_HOURS'], env['AGENTLAB_ON_BUSY']]).toEqual([
      '6',
      '4',
      'defer',
    ]);
  });

  test('bad values are named', () => {
    const bad = '\n[updates]\nagentlab = "weekly"\ntime = "25:00"\non_busy = "kill"\nwait_hours = -1\n';
    const message = failure(() => cluster('/srv/agentlab', bad));
    for (const words of ['agentlab must be', 'time must be', 'on_busy must be', 'wait_hours must be']) {
      expect(message).toContain(words);
    }
  });
});

describe('ImageRedeploy', () => {
  let s: Stack;
  let done: () => void;
  beforeEach(() => {
    let d: string;
    [d, done] = tempDir();
    s = new Stack(d);
  });
  afterEach(() => {
    done();
  });

  const whyNow = (text = s.text, force = false) => Effect.runSync(s.real.deploy.whyDeploy(s.cfg, s.stack, text, force));

  test('a newer image redeploys an idle agent', () => {
    s.runs(s.sara, [['r1', 't1', 'completed']]);
    const why = whyNow();
    expect([why.kind, why.detail]).toEqual(['newer', 'agentlab/agent:latest']);
    expect([why.deploys(), why.note(), why.skip()]).toEqual([true, ' (newer image: agentlab/agent:latest)', '']);
  });

  test('the same image changes nothing', () => {
    s.imageNow = 'sha256:running';
    const why = whyNow();
    expect([why.kind, why.detail, why.deploys(), why.note(), why.skip()]).toEqual(['current', '', false, '', '']);
  });

  test('an image that cannot be read never counts as newer', () => {
    s.imageNow = '';
    expect(s.why()).toEqual(['current', '']);
  });

  test('never mid-turn unless forced', () => {
    s.runs(s.sara, [['r1', 't1', 'running']]);
    const why = whyNow();
    expect([why.kind, why.detail, why.deploys()]).toEqual(['busy', 'sara', false]);
    expect(why.skip()).toBe('sara busy (a T3 turn is running); its new image goes live on the next apply');
    const forced = whyNow(s.text, true);
    expect([forced.kind, forced.detail, forced.deploys(), forced.note()]).toEqual(['asked', '', true, '']);
  });

  test('a changed file or no containers deploys without a note', () => {
    s.runs(s.sara, []);
    expect(s.why(`${s.text}\n`)).toEqual(['changed', '']);
    s.stopped = true; // docker ps lists none
    const why = whyNow();
    expect([why.kind, why.detail, why.deploys(), why.note()]).toEqual(['stopped', '', true, '']);
  });

  test('a dry run plans it with the reason', async () => {
    quiet();
    s.runs(s.sara, []);
    await Effect.runPromise(s.real.deploy.deploy(s.cfg, s.stack, 'agent', 'sara', new Plan(true, s.util)));
    expect(OUT.changes[0]?.change).toBe(`deploy ${s.stack} (newer image: agentlab/agent:latest)`);
  });
});

const AGENT_TEXT = `# agentlab-agent-sara.
services:
  agent:
    image: agentlab/agent:latest
    labels:
      agentlab.rendered: "abc123"
  files:
    image: x
    labels:
      agentlab.rendered: "abc123"
`;

describe('Settle', () => {
  type Row = [name: string, state: string, status: string, service: string, rendered: string];
  let views: Row[][];
  let errors: Record<string, string>; // container name -> the error Docker recorded starting it
  let runs: Record<string, string>; // container name -> the image id it runs, when not the tag's current 'new'
  let refs: Record<string, string>; // container name -> the image it was made from, when not 'img:latest'
  let gone: Set<string>; // image tags removed from the host
  let have: Set<string>; // images the rendered file names that are on the host
  let pullable: boolean;
  let pulled: string[];
  let slept: number;
  let t: number;
  let cfg: config.Cluster;
  let done: () => void;
  let at = 0;
  let last: Row[] = [];

  // the host as the test set it up: Docker's answers, and a clock that only moves when the code sleeps
  const host = () =>
    stacksOver(
      utilWith({
        run: fakeRun((cmd) => {
          if (cmd[1] === 'ps') {
            last = views[at++] ?? last;
            return [0, last.map((r) => r.join('\t')).join('\n')];
          }
          const name = cmd.at(-1) ?? '';
          if (cmd[1] === 'inspect' && cmd[3]?.includes('.Config.Image')) {
            return [0, `${refs[name] ?? 'img:latest'}\t${runs[name] ?? 'new'}`];
          }
          if (cmd[1] === 'inspect') return [0, errors[name] ?? ''];
          if (cmd[1] === 'image' && cmd[3] === '-f') return gone.has(name) ? [1, 'No such image'] : [0, 'new'];
          if (cmd[1] === 'image') return have.has(name) ? [0, '[]'] : [1, 'No such image'];
          if (cmd[1] === 'pull') {
            pulled.push(name);
            return pullable ? [0, ''] : [1, `Error response from daemon: manifest for ${name} not found`];
          }
          return undefined;
        }),
        sleep: (s) =>
          Effect.sync(() => {
            slept++;
            t += s;
          }),
        now: Effect.sync(() => t),
      }),
    );

  beforeEach(() => {
    let d: string;
    [d, done] = tempDir();
    cfg = cluster(d);
    views = [];
    errors = {};
    runs = {};
    refs = {};
    gone = new Set();
    have = new Set(['agentlab/agent:latest', 'x']);
    pullable = true;
    pulled = [];
    quiet();
    slept = 0;
    t = 0;
    at = 0;
    last = [];
  });
  afterEach(() => {
    done();
  });

  function settling(
    kind: StackKind = 'agent',
    timeoutS = 60,
    onStuck?: (names: string[]) => Effect.Effect<void>,
  ): Effect.Effect<void, unknown> {
    return host().deploy.settle(cfg, 'agentlab-agent-sara', kind, AGENT_TEXT, {
      timeoutS,
      ...(onStuck ? { onStuck } : {}),
    });
  }

  const settle = (kind?: StackKind, timeoutS?: number, onStuck?: (names: string[]) => Effect.Effect<void>) =>
    Effect.runPromise(settling(kind, timeoutS, onStuck));

  // the names a replacement was asked for
  const replacing = (replaced: string[][]) => (names: string[]) =>
    Effect.sync(() => {
      replaced.push(names);
    });

  test('a container Docker could not start fails at once with its error', async () => {
    views = [
      [
        ['agent-x', 'created', 'Created', 'agent', 'abc123'],
        ['files-x', 'running', 'Up', 'files', 'abc123'],
      ],
    ];
    errors = { 'agent-x': 'Bind for 0.0.0.0:80 failed: port is already allocated' };
    const message = await failureOf(settling());
    expect(slept).toBe(0);
    expect(message).toContain('failed to start');
    expect(message).toContain('port is already allocated');
  });

  test('waits until every service runs', async () => {
    const created: Row[] = [
      ['agent-x', 'created', 'Created', 'agent', 'abc123'],
      ['files-x', 'created', 'Created', 'files', 'abc123'],
    ];
    const running: Row[] = [
      ['agent-x', 'running', 'Up 2 seconds', 'agent', 'abc123'],
      ['files-x', 'running', 'Up', 'files', 'abc123'],
    ];
    views = [created, created, running];
    await settle();
    expect(slept).toBe(2);
  });

  test('created but never running fails with the states', async () => {
    views = [
      [
        ['agent-x', 'created', 'Created', 'agent', 'abc123'],
        ['files-x', 'running', 'Up', 'files', 'abc123'],
      ],
    ];
    const message = await failureOf(settling());
    expect(message).toContain('did not come up');
    expect(message).toContain('agent-x created');
  });

  test('old containers and leftovers do not count', async () => {
    views = [
      [
        ['agent-x', 'running', 'Up 3 days', 'agent', 'old999'],
        ['files-x', 'running', 'Up', 'files', 'abc123'],
      ],
      [
        ['f7f906c03f57_agent-x', 'running', 'Up', 'agent', 'abc123'],
        ['files-x', 'running', 'Up', 'files', 'abc123'],
      ],
    ];
    await failureOf(settling('agent', 20));
  });

  test('an old container that still stands gets one replacement', async () => {
    const stuck: Row[] = [
      ['agent-x', 'running', 'Up 3 days (unhealthy)', 'agent', 'old999'],
      ['files-x', 'running', 'Up', 'files', 'abc123'],
    ];
    const fresh: Row[] = [
      ['agent-x', 'running', 'Up 1 second', 'agent', 'abc123'],
      ['files-x', 'running', 'Up', 'files', 'abc123'],
    ];
    views = [...Array.from({ length: 40 }, () => stuck), fresh];
    const replaced: string[][] = [];
    quiet();
    await settle('agent', 20 * 60, replacing(replaced));
    expect(replaced).toEqual([['agent-x']]);
    expect(t).toBeGreaterThanOrEqual(stackFiles.STUCK_S);
  });

  test('a container of this render on an older image does not count, and gets one replacement', async () => {
    const running: Row[] = [
      ['agent-x', 'running', 'Up 3 days', 'agent', 'abc123'],
      ['files-x', 'running', 'Up', 'files', 'abc123'],
    ];
    views = [running];
    runs = { 'agent-x': 'old' };
    const replaced: string[][] = [];
    quiet();
    const message = await failureOf(settling('agent', 20 * 60, replacing(replaced)));
    expect(replaced).toEqual([['agent-x']]);
    expect(message).toContain('did not come up');
    expect(message).toContain('agent-x running (runs an older img:latest)');
  });

  test('a rebuilt image is newer by id, even when the cached build kept its old creation time', () => {
    const real = stacksOver(
      utilWith({
        run: fakeRun((cmd) => {
          if (cmd[1] === 'ps') return [0, 'c1\nc2'];
          if (cmd[1] === 'inspect') return [0, cmd.at(-1) === 'c1' ? 'img:latest\tsha256:old' : 'other:1\tsha256:o'];
          if (cmd[1] === 'image') return [0, cmd.at(-1) === 'img:latest' ? 'sha256:new' : 'sha256:o'];
          return undefined;
        }),
      }),
    );
    expect(Effect.runSync(real.deploy.staleImages(cfg, 'agentlab-agent-sara'))).toEqual(['img:latest']);
  });

  test('a container whose image is gone fails at once when the image its service wants is gone too', async () => {
    views = [
      [
        ['agent-x', 'running', 'Up 3 days', 'agent', 'abc123'],
        ['files-x', 'running', 'Up', 'files', 'abc123'],
      ],
    ];
    gone = new Set(['img:latest']);
    have = new Set(['x']);
    const message = await failureOf(settling());
    expect(slept).toBe(0);
    expect(pulled).toEqual([]); // agentlab's own images are built, never pulled
    expect(message).toContain('failed to start');
    expect(message).toContain(
      'agent-x running (its image img:latest is no longer on this host; agentlab/agent:latest is not on this host, ' +
        'and only a build makes it',
    );
  });

  // an upgrade (x:old -> x) whose old tag was removed while the old container still runs on it
  const upgrading: Row[] = [
    ['agent-x', 'running', 'Up', 'agent', 'abc123'],
    ['files-x', 'running', 'Up 3 days', 'files', 'old999'],
  ];
  const upgraded: Row[] = [
    ['agent-x', 'running', 'Up', 'agent', 'abc123'],
    ['files-y', 'running', 'Up 1 second', 'files', 'abc123'],
  ];

  test('an old container on an image no longer on the host waits for the deploy to replace it', async () => {
    views = [upgrading, upgrading, upgrading, upgraded];
    refs = { 'files-x': 'x:old' };
    gone = new Set(['x:old']);
    await settle();
    expect(slept).toBe(3);
    expect(pulled).toEqual([]);
  });

  test('the image a service wants, missing from the host, is pulled once while its old container waits', async () => {
    views = [upgrading, upgrading, upgrading, upgraded];
    refs = { 'files-x': 'x:old' };
    gone = new Set(['x:old']);
    have = new Set(['agentlab/agent:latest']);
    await settle();
    expect(pulled).toEqual(['x']);
    expect(slept).toBe(3);
  });

  test('an old container on a gone image still gets one replacement when the deploy never replaces it', async () => {
    views = [upgrading];
    refs = { 'files-x': 'x:old' };
    gone = new Set(['x:old']);
    const replaced: string[][] = [];
    await failureOf(settling('agent', 20 * 60, replacing(replaced)));
    expect(replaced).toEqual([['files-x']]);
  });

  test('an old container on a gone image fails at once when the image its service wants cannot be pulled', async () => {
    views = [upgrading];
    refs = { 'files-x': 'x:old' };
    gone = new Set(['x:old']);
    have = new Set(['agentlab/agent:latest']);
    pullable = false;
    const message = await failureOf(settling());
    expect(slept).toBe(0);
    expect(message).toContain(
      'files-x running (its image x:old is no longer on this host; x is not on this host and cannot be pulled: ' +
        'Error response from daemon: manifest for x not found)',
    );
  });

  test('the deploy log says each change of the containers, once', async () => {
    views = [upgrading, upgrading, upgraded];
    await settle();
    const progress = OUT.messages.filter((m) => m.startsWith('agentlab-agent-sara +'));
    expect(progress).toEqual([
      'agentlab-agent-sara +0s: agent-x running, files-x running; Coolify: -',
      'agentlab-agent-sara +3s: agent-x running, files-y running; Coolify: -', // polled after 1 s, then 2 s
    ]);
  });

  test('the services and images are read from the rendered file', () => {
    expect(stackFiles.composeImages(AGENT_TEXT)).toEqual(
      new Map([
        ['agent', 'agentlab/agent:latest'],
        ['files', 'x'],
      ]),
    );
    expect(stackFiles.composeImages('# a.\nservices:\n  a:\n    image: "gtstef/filebrowser:2.1.0-stable"\n')).toEqual(
      new Map([['a', 'gtstef/filebrowser:2.1.0-stable']]),
    );
  });

  test('force remove kills the shim of a container that never exits', () => {
    const cid = 'a'.repeat(64);
    const calls: string[][] = [];
    quiet();
    const real = stacksOver(
      utilWith({
        run: fakeRun((cmd) => {
          if (cmd[0] === 'docker' && cmd[1] === 'rm') {
            const tries = calls.filter((c) => c[0] === 'docker' && c[1] === 'rm').length;
            return tries > 1 ? [0, ''] : [1, 'did not receive an exit event'];
          }
          if (cmd[0] === 'docker' && cmd[1] === 'inspect') return [0, cid];
          if (cmd[0] === 'pgrep') return [0, '4242'];
          return undefined;
        }, calls),
      }),
    );
    Effect.runSync(real.deploy.forceRemove('agent-x'));
    expect(calls).toContainEqual(['kill', '-9', '4242']);
    expect(calls.find((c) => c[0] === 'pgrep')?.join(' ')).toContain(`-id ${cid}`);
    expect(OUT.warnings.at(-1)).toContain('reboot');
  });

  test('leftovers are reported once the stack is up', async () => {
    views = [
      [
        ['f7f906c03f57_agent-x', 'exited', 'Exited (0)', 'agent', 'abc123'],
        ['agent-x', 'running', 'Up', 'agent', 'abc123'],
        ['files-x', 'running', 'Up', 'files', 'abc123'],
      ],
    ];
    quiet();
    await settle();
    expect(OUT.warnings.at(-1)).toContain('f7f906c03f57_agent-x');
  });

  test('an unconfigured companion counts as up', async () => {
    views = [
      [
        ['c-x', 'exited', 'Exited (0) 5 seconds ago', 'agent', 'abc123'],
        ['f', 'running', 'Up', 'files', 'abc123'],
      ],
    ];
    await settle('companion');
  });

  test('services are read from the rendered file', () => {
    expect(stackFiles.composeServices(AGENT_TEXT)).toEqual(new Set(['agent', 'files']));
    expect(renderNames.renderedDigest(AGENT_TEXT)).toBe('abc123');
  });

  test('every rendered service is stamped with its render', () => {
    const text =
      Effect.runSync(host().render.allFiles(cfg)).get('compose/agentlab-agent-sara/docker-compose.yml') ?? '';
    const digest = renderNames.renderedDigest(text);
    expect(digest).toMatch(/^[0-9a-f]{16}$/);
    const stamps = [...text.matchAll(/agentlab\.rendered: "?(\w+)/g)].map((m) => m[1]);
    expect(stamps).toEqual(Array.from({ length: stackFiles.composeServices(text).size }, () => digest));
  });
});

describe('CoolifyWait', () => {
  // an Api whose calls answer `answers` in turn; the calls it got, and the sleeps of the wait
  function api(...answers: unknown[]) {
    const calls: string[] = [];
    const slept: number[] = [];
    const util = utilWith({
      sleep: (s) =>
        Effect.sync(() => {
          slept.push(s);
        }),
      now: Effect.succeed(0),
    });
    const coolify = stacksOver(util).coolify;
    const a: CoolifyApi = {
      ...coolify.api(cluster()),
      call: (method, path) =>
        Effect.sync(() => {
          calls.push(`${method} ${path}`);
          return answers.shift();
        }),
    };
    return { coolify, a, calls, slept };
  }

  test('waits for the queued deployment', async () => {
    const { coolify, a, slept } = api({ status: 'queued' }, { status: 'in_progress' }, { status: 'finished' });
    await Effect.runPromise(coolify.wait(a, 'agentlab-core', 'd1', 600));
    expect(slept).toHaveLength(2);
  });

  test("a failed deployment surfaces Coolify's log", async () => {
    const logs =
      '[{"output": "Pulling"}, {"output": "Error response from daemon: Conflict. The container name is in use"}]';
    const { coolify, a } = api({ status: 'failed', logs });
    const message = await failureOf(coolify.wait(a, 'agentlab-agent-sara', 'd1', 600));
    expect(message).toContain('Conflict');
  });

  test('deploy waits only when Coolify gives a deployment id', async () => {
    const [d, done] = tempDir();
    try {
      writeFileSync(coolifyNames.uuidFile(d), 'svc1');
      const cfg = cluster();
      const waits = api({}, { deployments: [{ deployment_uuid: 'd1' }] }, { status: 'finished' });
      await Effect.runPromise(waits.coolify.deploy(waits.a, cfg, 'agentlab-core', 'core', null, d, 'services: {}\n'));
      expect(waits.calls.at(-1)).toBe('GET /deployments/d1');
      const started = api({}, { message: 'Service deployment started.' });
      await Effect.runPromise(
        started.coolify.deploy(started.a, cfg, 'agentlab-core', 'core', null, d, 'services: {}\n'),
      );
      expect(started.calls.some((c) => c.startsWith('GET /deployments/'))).toBe(false);
    } finally {
      done();
    }
  });
});
