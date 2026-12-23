// Ported from cli/tests/test_cli.py (DoctorHost) and test_health.py (DoctorStacks): doctor's host, disk, safeguard and
// stack checks, each over a fake host.
import { beforeAll, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdirSync, writeFileSync } from 'node:fs';
import type * as config from '#agentctl/src/core/config.ts';
import { SetupReadinessService } from '#agentctl/src/features/setup/readiness.service.ts';
import { StacksPinsService } from '#agentctl/src/features/stacks/index.ts';
import { Checks, type Check } from '#agentctl/src/features/stacks/utils/health.ts';
import { fakeRun } from '#tests/agentctl/support/layers.ts';
import { doctorWith } from '#tests/agentctl/support/doctor-with.ts';
import { BASE, byId, companion, NETBIRD, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { healthy, machine, reported, type Machine } from '#tests/agentctl/support/machine.ts';

beforeAll(() => {
  quiet();
});

describe('DoctorHost', () => {
  async function host(os: string, kernel: string, isolation = 'sysbox'): Promise<Record<string, Check>> {
    const cfg = resolve(BASE, { cluster__isolation: isolation });
    const c = new Checks();
    const { host: svc } = doctorWith({
      probe: {
        osRelease: Effect.succeed(os),
        release: Effect.succeed(kernel),
        memTotal: Effect.succeed(256 * 2 ** 30),
      },
    });
    await Effect.runPromise(svc.hostChecks(cfg, c));
    return byId(c.items);
  }
  const ubuntu = 'PRETTY_NAME="Ubuntu 24.04 LTS"\nID=ubuntu\nVERSION_ID="24.04"\n';

  test('Debian 13 with its 6.12 kernel is fine', async () => {
    const got = await host(
      'PRETTY_NAME="Debian GNU/Linux 13 (trixie)"\nID=debian\nVERSION_ID="13"\n',
      '6.12.0-1-amd64',
    );
    expect([got['os']?.ok, got['kernel']?.ok]).toEqual([true, true]);
    expect(got['os']?.message).toBe('OS: Debian GNU/Linux 13 (trixie)');
  });

  describe('the iOS simulator', () => {
    async function ios(enabled: boolean, present: string[], dri: string[] = []): Promise<Record<string, Check>> {
      const cfg = resolve(BASE, { ios__enabled: enabled });
      const c = new Checks();
      const { host: svc } = doctorWith({
        util: { exists: (p) => Effect.succeed(present.includes(p)), list: () => Effect.succeed(dri) },
      });
      await Effect.runPromise(svc.ios(cfg, c));
      return byId(c.items);
    }
    const shared = '/srv/agentlab/shared/ios';
    const all = [`${shared}/x86sim.AppImage`, `${shared}/applesim`, `${shared}/runtimes/ios-27.2-24B8117-arm64`];

    test('nothing is checked while it is off', async () => {
      expect(await ios(false, [])).toEqual({});
    });

    test('missing shared assets point to agentctl ios install', async () => {
      const got = await ios(true, [all[0] ?? '']);
      expect([got['ios-assets']?.ok, got['ios-assets']?.fix]).toEqual([false, 'agentctl ios install']);
      expect(got['ios-assets']?.message).toContain('applesim, runtimes/ios-27.2-24B8117-arm64');
      expect((await ios(true, all))['ios-assets']?.ok).toBe(true);
    });

    test('it says which GPU path agents get', async () => {
      expect((await ios(true, all))['ios-gpu']?.message).toContain('CPU');
      expect((await ios(true, all, ['renderD128']))['ios-gpu']?.message).toContain('DRI render node');
      expect((await ios(true, [...all, '/dev/nvidia0']))['ios-gpu']?.message).toContain('NVIDIA');
    });
  });

  test('an agent with gpu = true runs with the NVIDIA driver that is loaded, or is told to be applied again', async () => {
    const cfg = resolve(BASE.replace('owner = "sara@example.com"', 'owner = "sara@example.com"\ngpu = true'));
    const gpu = async (driver: string, env: string) => {
      const c = new Checks();
      const { host: svc } = doctorWith({
        util: {
          exists: () => Effect.succeed(false),
          readText: () => Effect.succeed(driver),
          run: fakeRun((cmd) => [0, cmd.includes('ps') ? 'c1\n' : env]),
        },
      });
      await Effect.runPromise(svc.gpu(cfg, c));
      return c.items.map((i) => [i.id, i.ok]);
    };
    const loaded = 'NVRM version: NVIDIA UNIX x86_64 Kernel Module  610.57.04  Thu Feb 22\n';
    expect(await gpu(loaded, 'A=1\nAGENTLAB_GPU=610.57.04\n')).toEqual([
      ['gpu-driver', true],
      ['gpu-agent', true],
    ]);
    expect(await gpu(loaded, 'AGENTLAB_GPU=550.54.14\n')).toEqual([
      ['gpu-driver', true],
      ['gpu-agent', false],
    ]);
    expect(await gpu('', '')).toEqual([['gpu-driver', false]]);
  });

  test('kernel thresholds for Sysbox', async () => {
    expect((await host(ubuntu, '5.15.0'))['kernel']?.severity).toBe('warning');
    expect((await host(ubuntu, '5.10.0'))['kernel']?.severity).toBe('error');
    expect((await host(ubuntu, '5.10.0', 'unconfined'))['kernel']?.ok).toBe(true);
  });

  test("room on each filesystem holding Docker's, containerd's or agentlab's data: 80% warns, 95% fails", async () => {
    const GB = 1e9;
    const fs: Record<string, { dev: number; used: number; avail: number }> = {
      '/var/lib/docker': { dev: 1, used: 85 * GB, avail: 15 * GB },
      '/var/lib/containerd': { dev: 1, used: 85 * GB, avail: 15 * GB },
      '/srv/agentlab': { dev: 2, used: 96 * GB, avail: 4 * GB },
    };
    const c = new Checks();
    const { storage } = doctorWith({
      probe: { dockerRoot: Effect.succeed('/var/lib/docker'), filesystem: (path) => Effect.succeed(fs[path] ?? null) },
    });
    await Effect.runPromise(storage.room(resolve(), c));
    expect(c.items.map((i) => [i.id, i.severity, i.message])).toEqual([
      [
        'room-/var/lib/docker',
        'warning',
        'disk room for /var/lib/docker, /var/lib/containerd: 85 GB used, 15 GB free (85%)',
      ],
      ['room-/srv/agentlab', 'error', 'disk room for /srv/agentlab: 96 GB used, 4.0 GB free (96%)'],
    ]);
    expect(c.items[1]?.fix).toStartWith('past 95% writes start failing: free space (sudo agentctl storage clean)');
  });

  test('a base package added after the install is named with its fix', async () => {
    const c = new Checks();
    const { host } = doctorWith({ preflight: { missingBase: () => Effect.succeed(['btrfs-progs']) } });
    await Effect.runPromise(host.prerequisites(resolve(), c));
    const got = byId(c.items)['host-base'];
    expect([got?.ok, got?.message]).toEqual([false, 'host packages not installed: btrfs-progs']);
    expect(got?.fix).toContain('sudo agentctl update');
    expect(got?.fix).toContain('apt-get install -y btrfs-progs');
  });

  test('an old Sysbox drop-in is flagged', async () => {
    const [d, done] = tempDir();
    try {
      const dropin = `${d}/agentlab.conf`;
      writeFileSync(dropin, 'ExecStart=/usr/bin/sysbox-mgr --subid-range-size 262144\n');
      const c = new Checks();
      const { host: svc } = doctorWith({
        util: { run: fakeRun(() => [0, '{"sysbox-runc":{}}']) },
        probe: { oldSysboxDropin: dropin, active: () => Effect.succeed(true) },
      });
      await Effect.runPromise(svc.sysbox(c));
      const got = byId(c.items);
      expect(got['sysbox']?.ok).toBe(true);
      expect(got['sysbox-dropin']?.ok).toBe(false);
      expect(got['sysbox-dropin']?.fix).toContain('agentctl install --only sysbox');
    } finally {
      done();
    }
  });

  test('tasks hung dying or dumping core are flagged with their container', async () => {
    const cid = 'a'.repeat(64);
    const tasks: Record<string, [string, string, number, string][]> = {
      '100': [
        ['100', 'D', 0, 'wait_task_inactive'],
        ['101', 'D', 0x4, 'do_exit'],
      ], // the qemu of #31
      '200': [['200', 'D', 0x4, 'do_exit']], // dying while it flushes, gone on the second look
      '300': [['300', 'D', 0, 'io_schedule']], // an ordinary disk wait
      '400': [['400', 'S', 0x4, 'do_wait']],
    };
    const [proc, done] = tempDir();
    try {
      const c = new Checks();
      for (const [pid, threads] of Object.entries(tasks)) {
        for (const [tid, state, flags, wchan] of threads) {
          mkdirSync(`${proc}/${pid}/task/${tid}`, { recursive: true });
          writeFileSync(
            `${proc}/${pid}/task/${tid}/stat`,
            `${tid} (qemu-system-x86) ${state} 1 1 1 0 -1 ${flags} 0 0\n`,
          );
          writeFileSync(`${proc}/${pid}/task/${tid}/wchan`, wchan);
        }
        writeFileSync(`${proc}/${pid}/cgroup`, `0::/system.slice/docker-${cid}.scope\n`);
      }
      const recover = (): Effect.Effect<void> =>
        Effect.sync(() => {
          writeFileSync(`${proc}/200/task/200/stat`, '200 (qemu-system-x86) R 1 1 1 0 -1 4 0 0\n');
        });
      const { safeguards } = doctorWith({ util: { run: fakeRun(() => [0, `${cid} agent-demo\n`]), sleep: recover } });
      await Effect.runPromise(safeguards.stuck(c, proc));
      expect(c.items.length).toBe(1);
      const got = c.items[0];
      expect([got?.id, got?.severity]).toEqual(['stuck-tasks', 'warning']);
      expect(got?.message).toBe('stuck in the kernel, unkillable: pid 100 qemu-system-x86 (dumping core, agent-demo)');
      expect(got?.fix).toContain('forced reset');
    } finally {
      done();
    }
  });

  test('no stuck tasks, no check', async () => {
    const [proc, done] = tempDir();
    try {
      const c = new Checks();
      const { safeguards } = doctorWith({
        util: { sleep: () => Effect.die(new Error('no second look without a first find')) },
      });
      await Effect.runPromise(safeguards.stuck(c, proc));
      expect(c.items).toEqual([]);
    } finally {
      done();
    }
  });
});

describe('DoctorStacks', () => {
  test('a companion waiting for its owner to set it up is a warning, not a failure', async () => {
    const cfg = resolve();
    const sara = cfg.agents[0] as config.AgentCfg;
    cfg.companions = [{ ...companion('digest'), display_name: 'Digest' }, companion('sherlock')];
    const status: Record<string, Record<string, unknown>> = {
      digest: {
        state: 'not configured',
        error: 'not configured: missing owner.txt, bot-token.txt (add them on the hub, then restart)',
      },
      sherlock: { state: 'failed', error: 'boom' },
    };
    const { stacks } = doctorWith({
      util: { run: fakeRun(() => [0, '/x']) },
      companions: { status: (_c, comp) => Effect.succeed(status[comp.name] ?? null) },
      deploy: { containers: (_c, _s, _service, allStates) => Effect.succeed(allStates ? ['c1'] : []) },
    });
    const c = new Checks();
    await Effect.runPromise(stacks.stacks(cfg, c));
    const items = Object.fromEntries(c.items.map((i) => [i.id, i]));
    const digest = items['stack-agentlab-companion-digest'];
    const sherlock = items['stack-agentlab-companion-sherlock'];
    expect(digest?.severity).toBe('warning');
    expect(digest?.message).toBe(
      `digest companion (${sara.owner}) is not configured: missing owner.txt, bot-token.txt`,
    );
    expect(digest?.fix).toBe(`${sara.owner} adds them on the hub (Companions → Digest), then restarts it`);
    expect([sherlock?.severity, sherlock?.fix]).toEqual(['error', 'agentctl apply']); // really down
  });

  describe('T3 Connect', () => {
    // each agent's T3 says what `t3 status --json` prints; sara's container is on, omar's off, and a third is not running
    const status = (enabled: boolean | null): string =>
      JSON.stringify({ connect: enabled === null ? null : { enabled } });
    async function checked(cfg: config.Cluster, answers: Record<string, string>): Promise<Check[]> {
      const { stacks } = doctorWith({
        util: {
          run: fakeRun((cmd) => {
            const id = cmd[4] ?? '';
            return id in answers ? [0, answers[id] ?? ''] : [1, ''];
          }),
        },
        deploy: {
          containers: (_c, stack) =>
            Effect.succeed(
              stack === 'agentlab-agent-sara' ? ['sara-c'] : stack === 'agentlab-agent-omar' ? ['omar-c'] : [],
            ),
        },
      });
      const c = new Checks();
      await Effect.runPromise(stacks.t3Connect(cfg, c));
      return c.items;
    }

    test('warns for each agent whose T3 Connect is on while the cluster does not allow it', async () => {
      const got = await checked(resolve(BASE), { 'sara-c': status(true), 'omar-c': status(false) });
      expect(got.map((i) => [i.id, i.ok, i.severity])).toEqual([
        ['t3-connect-sara', false, 'warning'],
        ['t3-connect-omar', true, 'ok'],
      ]);
      expect(got[0]?.message).toContain('sara: T3 Connect is on');
      expect(got[0]?.fix).toContain('agentctl update --resume');
    });

    test('a null answer is off, and an agent whose T3 does not answer or is not running says nothing', async () => {
      const got = await checked(resolve(BASE), { 'sara-c': status(null), 'omar-c': 'not json' });
      expect(got.map((i) => [i.id, i.ok])).toEqual([['t3-connect-sara', true]]);
    });

    test('says nothing when the cluster allows T3 Connect', async () => {
      expect(await checked(resolve(BASE, { t3__connect: true }), { 'sara-c': status(true) })).toEqual([]);
    });
  });
});

describe('DoctorHost: what setup checks first', () => {
  const cfg = resolve(NETBIRD, {
    cluster__isolation: 'sysbox',
    auth__netbird: { address: '100.64.1.5', management_url: 'https://nb.example.com/api' },
  });

  async function checksOf(m: Machine): Promise<Record<string, Check>> {
    m.answers = { 'https://nb.example.com/api/peers': { status: 401 } };
    const its = machine(m);
    const readiness = SetupReadinessService.make(
      its.util,
      {
        candidate: () => Effect.succeed(true),
        missingBase: () => Effect.succeed([]),
        jre: () => Effect.succeed(''),
        problems: () => Effect.succeed([]),
      },
      StacksPinsService.make(its.util),
      its.host,
    );
    const c = new Checks();
    await Effect.runPromise(doctorWith({ readiness }).host.network(cfg, c));
    return byId(c.items);
  }

  test("the report's machine: each problem is a failed check with its fix, and nothing is pulled or changed", async () => {
    const m = reported();
    const got = await checksOf(m);
    expect(got['container-dns']).toMatchObject({ ok: false, severity: 'error' });
    expect(got['container-dns']?.fix).toContain('daemon.json');
    expect(got['sysbox-version']).toMatchObject({ ok: false, severity: 'error' });
    expect(got['sysbox-version']?.fix).toContain('agentctl install --only sysbox');
    expect(got['sysbox-fuse3']).toMatchObject({ ok: false });
    expect(got['sysbox-fuse3']?.fix).toContain('fuse3');
    expect(got['auth-netbird']).toMatchObject({ ok: true });
    expect(got['daemon-json']).toMatchObject({ ok: true });
    expect(JSON.parse(m.daemon ?? '')).not.toHaveProperty('dns'); // doctor never edits daemon.json
  });

  test('a healthy machine has every one of them green', async () => {
    const got = await checksOf(healthy());
    expect(Object.values(got).filter((c) => !c.ok)).toEqual([]);
    expect(Object.keys(got)).toContain('container-dns');
  });

  test('a conflicting daemon.json and a blocked 443 are named', async () => {
    const got = await checksOf({
      ...healthy(),
      daemon: JSON.stringify({ 'userns-remap': 'default' }),
      https: false,
    });
    expect(got['daemon-userns']?.ok).toBe(false);
    expect(got['container-https']?.ok).toBe(false);
  });
});
