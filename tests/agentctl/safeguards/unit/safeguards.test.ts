// The host's safeguards apply owns: the autoheal timer, zram and (on WSL) the cache trim, each replacing a hand-made one,
// the services' memory reservation and the watchdog; idempotent, a dry run only says what it would do, and doctor
// reports what it observed.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Effect } from 'effect';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Cluster } from '#agentctl/src/core/config.ts';
import { OUT, Plan } from '#agentctl/src/core/util.ts';
import {
  earlyoom,
  safeguards as guards,
  SafeguardsUnitsService,
  type UnitsHost,
} from '#agentctl/src/features/safeguards/index.ts';
import { Checks } from '#agentctl/src/features/stacks/utils/health.ts';
import { doctorWith } from '#tests/agentctl/support/doctor-with.ts';
import { BASE, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';
import { deployWith, disksWith } from '#tests/agentctl/support/storage.ts';

let done: () => void = () => undefined;
let dir = '';
const cfg = { data: '/srv/agentlab' };

beforeEach(() => {
  quiet();
  const [d, cleanup] = tempDir();
  done = cleanup;
  dir = d;
});

afterEach(() => {
  done();
});

// The units service over a host whose units are (or aren't) on, and whether it has a watchdog device, its files in the
// test's folder; the commands it got.
function hostWith(state: { timer: boolean; watchdog?: boolean }) {
  const calls: string[][] = [];
  const on = new Set(
    state.timer
      ? [`${guards.AUTOHEAL}.timer`, `${guards.ZRAM}.service`, `${guards.CACHE_TRIM}.timer`, `${guards.FSTRIM}.timer`]
      : [],
  );
  const util = utilWith({
    run: fakeRun((cmd) => {
      if (cmd.slice(0, 3).join(' ') === 'systemctl enable --now') on.add(cmd[3] ?? '');
      return undefined;
    }, calls),
  });
  const host: UnitsHost = {
    active: (unit) => Effect.succeed(on.has(unit)),
    enabled: (unit) => Effect.succeed(on.has(unit)),
    ramBytes: Effect.succeed(32 * 2 ** 30),
    hasWatchdog: Effect.sync(() => state.watchdog ?? true),
  };
  const files = Object.fromEntries(
    Object.keys(guards.files).map((key) => [key, join(dir, key)]),
  ) as typeof guards.files;
  const service = SafeguardsUnitsService.make(util, host, disksWith(util, deployWith()), files);
  return { calls, files, service, plan: (dry: boolean) => new Plan(dry, util) };
}

test('the script restarts a container unhealthy for 6 checks and records it for the watcher', () => {
  const text = guards.script(cfg);
  expect(text).toContain('docker ps --filter health=unhealthy');
  expect(text).toContain('-ge 6 ]');
  expect(text).toContain('docker restart -t 30');
  expect(text).toContain('log=/srv/agentlab/hub/watch/autoheal.jsonl');
  expect(guards.service()).toContain('MemoryMax=128M');
  expect(guards.service()).toContain('MemoryHigh=96M');
  expect(guards.timer()).toContain('OnUnitActiveSec=1min');
  expect(guards.reserve()).toContain('MemoryLow=6G');
});

test('the script writes one JSON line per restart, and leaves the checks’ own containers alone', () => {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  // a docker with two containers unhealthy for 7 checks: jellyfin, and a check's throwaway hub (labelled agentlab.check)
  writeFileSync(
    join(bin, 'docker'),
    '#!/bin/bash\ncase "$1 $2" in\n"ps --filter") printf "abc \\ndef 1\\n" ;;\n"inspect -f") case "$3" in *Failing*) echo 7 ;; *) [ "$4" = abc ] && echo /jellyfin || echo /agentlab-hub-test-1-0 ;; esac ;;\nesac\n',
  );
  chmodSync(join(bin, 'docker'), 0o755);
  const log = join(dir, 'data', 'hub', 'watch', 'autoheal.jsonl');
  writeFileSync(join(dir, 'heal'), guards.script({ data: join(dir, 'data') }));
  const p = Bun.spawnSync(['bash', join(dir, 'heal')], {
    env: { ...process.env, PATH: `${bin}:${process.env['PATH']}` },
  });
  expect(p.stdout.toString()).toContain('restarting jellyfin: unhealthy, 7 failed checks in a row');
  expect(p.stdout.toString()).not.toContain('agentlab-hub-test');
  const line = JSON.parse(readFileSync(log, 'utf8').trim()) as Record<string, unknown>;
  expect(line).toMatchObject({ container: 'jellyfin', streak: 7, ok: true });
  expect(typeof line['at']).toBe('number');
});

// Runs the autoheal script over a fake docker whose one unhealthy container is the agent sara's, with `streak` failed
// checks; the restarts asked of docker, and what the script said.
function heal(
  streak: number,
  stall: 'fresh' | 'old' | 'none',
  deployed: 'compose' | 'coolify' = 'compose',
): { restarted: string[]; said: string } {
  const root = mkdtempSync(join(tmpdir(), 'heal-'));
  try {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const calls = join(root, 'restarts');
    writeFileSync(
      join(bin, 'docker'),
      [
        '#!/bin/bash',
        'case "$1" in',
        '  ps) printf "abc \\n" ;;',
        '  restart) echo "${@: -1}" >>' + calls + ' ;;',
        '  inspect) case "$3" in',
        `    *FailingStreak*) echo ${streak} ;;`,
        '    *.Name*) echo /sara-agent ;;',
        // Coolify: the project is the service's uuid, the stack's name is in coolify.resourceName
        `    *compose.project*) echo ${deployed === 'coolify' ? 'azvccopkhmw4rzclmnmy' : 'agentlab-agent-sara'} ;;`,
        `    *coolify.resourceName*) echo ${deployed === 'coolify' ? 'agentlab-agent-sara' : ''} ;;`,
        '    *compose.service*) echo agent ;;',
        '    *Health.Log*) printf "curl: (28) timed out\\n\\n" ;;',
        '  esac ;;',
        'esac',
        '',
      ].join('\n'),
    );
    chmodSync(join(bin, 'docker'), 0o755);
    const data = join(root, 'data');
    mkdirSync(join(data, 'hub', 'watch'), { recursive: true });
    if (stall !== 'none') {
      const file = join(data, 'hub', 'watch', 'stall.json');
      writeFileSync(file, JSON.stringify({ at: 1, stalled: true, numbers: [] }, null, 1));
      if (stall === 'old') utimesSync(file, 1, 1);
    }
    writeFileSync(join(root, 'heal'), guards.script({ data }));
    const p = Bun.spawnSync(['bash', join(root, 'heal')], {
      env: { ...process.env, PATH: `${bin}:${process.env['PATH']}` },
    });
    let restarted: string[] = [];
    try {
      restarted = readFileSync(calls, 'utf8').trim().split('\n');
    } catch {
      restarted = [];
    }
    return { restarted, said: p.stdout.toString() };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('an agent is restarted only after an hour of failed checks, and never while the server stalls', () => {
  const early = heal(10, 'none');
  expect(early.restarted).toEqual([]);
  expect(early.said).toContain('not restarting sara-agent yet: an agent, unhealthy for 10 checks');
  expect(early.said).toContain('last check: curl: (28) timed out');
  const stalled = heal(90, 'fresh');
  expect(stalled.restarted).toEqual([]);
  expect(stalled.said).toContain('not restarting sara-agent: unhealthy for 90 checks while the server stalls');
  const late = heal(guards.AGENT_FAILED_CHECKS, 'none');
  expect(late.restarted).toEqual(['abc']);
  expect(late.said).toContain(
    'restarting sara-agent: unhealthy, 60 failed checks in a row (last check: curl: (28) timed out)',
  );
  // a verdict that is no longer fresh no longer holds a restart back
  expect(heal(90, 'old').restarted).toEqual(['abc']);
});

test('an agent deployed by Coolify, its project named by uuid, gets the same hour of failed checks', () => {
  const early = heal(10, 'none', 'coolify');
  expect(early.restarted).toEqual([]);
  expect(early.said).toContain('not restarting sara-agent yet: an agent, unhealthy for 10 checks');
  expect(heal(guards.AGENT_FAILED_CHECKS, 'none', 'coolify').restarted).toEqual(['abc']);
});

test('apply replaces the hand-made autoheal, writes its own and turns the timer on; again changes nothing', async () => {
  const { calls, files, plan, service } = hostWith({ timer: false });
  writeFileSync(files.handTimer, '[Timer]\n');
  writeFileSync(files.handService, '[Service]\n');
  writeFileSync(files.handScript, '#!/bin/bash\n');
  await Effect.runPromise(service.ensureAutoheal(cfg, plan(false)));
  for (const f of [files.handTimer, files.handService, files.handScript]) {
    expect(existsSync(f)).toBe(false);
  }
  expect(readFileSync(files.script, 'utf8')).toBe(guards.script(cfg));
  expect(readFileSync(files.timer, 'utf8')).toBe(guards.timer());
  expect(calls).toEqual([
    ['systemctl', 'disable', '--now', 'homelab-autoheal.timer'],
    ['systemctl', 'daemon-reload'],
    ['systemctl', 'enable', '--now', 'agentlab-autoheal.timer'],
  ]);
  calls.length = 0;
  OUT.changes = [];
  await Effect.runPromise(service.ensureAutoheal(cfg, plan(false)));
  expect(calls).toEqual([]);
  expect(OUT.changes).toEqual([]);
});

test('every script unit is capped at 128M and reclaims its page cache from 96M, before the limit kills it', () => {
  for (const unit of [guards.service(), guards.zramService(), guards.trimService(), guards.fstrimService()]) {
    expect(unit).toMatch(/^MemoryHigh=96M$/m);
    expect(unit).toMatch(/^MemoryMax=128M$/m);
    expect(unit.indexOf('MemoryHigh=')).toBeLessThan(unit.indexOf('MemoryMax='));
  }
});

test('zram is a quarter of the RAM, at most 8 GiB, and leaves a zram swap already on alone', () => {
  expect(guards.zramSize(8 * 2 ** 30)).toBe('2048M');
  expect(guards.zramSize(32 * 2 ** 30)).toBe('8192M');
  expect(guards.zramSize(128 * 2 ** 30)).toBe('8192M');
  const text = guards.zramScript(16 * 2 ** 30, true);
  expect(text).toContain("if ! grep -q '^/\\(dev/\\)\\?zram' /proc/swaps; then");
  expect(text).toContain('--size 4096M');
  expect(text).toContain('swapon -p 100 /dev/zram$n');
  expect(guards.zramService()).toContain('MemorySwapMax=0');
  expect(guards.zramService()).toContain('WantedBy=multi-user.target');
  const p = Bun.spawnSync(['bash', '-n', '-c', text]);
  expect(p.exitCode).toBe(0);
});

test('on WSL the boot script keeps 512 MiB free for Windows’ connections, less on a small one, none elsewhere', () => {
  expect(guards.wslFreeKb(32 * 2 ** 30)).toBe(524_288);
  expect(guards.wslFreeKb(128 * 2 ** 30)).toBe(524_288);
  expect(guards.wslFreeKb(8 * 2 ** 30)).toBe(262_144);
  expect(guards.zramScript(32 * 2 ** 30, true)).toContain('sysctl -q vm.min_free_kbytes=524288');
  expect(guards.zramScript(32 * 2 ** 30, true)).toContain(
    'sysctl -qe vm.watermark_scale_factor=200 vm.compaction_proactiveness=90',
  );
  expect(guards.zramScript(32 * 2 ** 30, false)).not.toContain('min_free_kbytes');
});

test('a boot script that changed runs again now, not at the next boot', async () => {
  const { calls, files, plan, service } = hostWith({ timer: true });
  writeFileSync(files.zramScript, guards.zramScript(32 * 2 ** 30, false));
  writeFileSync(files.zramService, guards.zramService());
  await Effect.runPromise(service.ensureZram(plan(false), true));
  expect(readFileSync(files.zramScript, 'utf8')).toBe(guards.zramScript(32 * 2 ** 30, true));
  expect(calls).toEqual([
    ['systemctl', 'daemon-reload'],
    ['systemctl', 'restart', 'agentlab-zram.service'],
  ]);
});

// Runs the trim script over a free whose cache starts at `from` MB and loses `step` MB at each reading after the first;
// reclaim, drop_caches and the log are files here. Returns the readings made, what was dropped and the log.
function trimmed(from: number, step: number, reclaims: boolean) {
  const at = mkdtempSync(join(dir, 'trim-'));
  const path = (name: string) => join(at, name);
  const read = (name: string) => (existsSync(path(name)) ? readFileSync(path(name), 'utf8') : '');
  writeFileSync(
    path('free'),
    `#!/bin/bash\nn=$(cat ${at}/n 2>/dev/null || echo 0); echo $((n + 1)) >${at}/n\necho "Mem: 1 2 3 4 $((${from} - n * ${step})) 6"\n`,
  );
  writeFileSync(path('sync'), '#!/bin/bash\n');
  for (const f of ['free', 'sync']) chmodSync(path(f), 0o755);
  const text = guards
    .trimScript()
    .replace('/proc/sys/vm/drop_caches', path('drop'))
    .replace(guards.files.reclaim, reclaims ? path('reclaim') : path('none/reclaim'))
    .replaceAll(guards.files.trimLog, path('log'));
  writeFileSync(path('trim'), text);
  const p = Bun.spawnSync(['bash', path('trim')], { env: { ...process.env, PATH: `${at}:${process.env['PATH']}` } });
  expect(p.exitCode).toBe(0);
  return { readings: Number(read('n')), drop: read('drop').trim(), reclaim: read('reclaim').trim(), log: read('log') };
}

test('the cache trim gives back the least used cache in steps, 3 GiB at most a run, and never drops it whole', () => {
  const r = trimmed(20_000, 256, true);
  expect(r).toMatchObject({ readings: 14, drop: '', reclaim: '256M swappiness=0' }); // before, 12 steps, after
  expect(r.log).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d cache 20000 MB -> 16672 MB: released 3328 MB\n$/);
  expect(guards.trimTimer()).toContain('OnUnitActiveSec=15min');
});

test('the cache trim stops at 8 GiB, and leaves a smaller cache alone', () => {
  expect(trimmed(8600, 256, true).readings).toBe(4); // before, 8344, 8088 (stops), after
  expect(trimmed(8192, 256, true)).toEqual({ readings: 1, drop: '', reclaim: '', log: '' });
});

test('on a kernel that cannot reclaim by use the cache trim drops the cache whole', () => {
  const r = trimmed(9000, 7500, false);
  expect(r.drop).toBe('1');
  expect(r.log).toEndWith('cache 9000 MB -> 1500 MB: released 7500 MB\n');
});

test('apply replaces the hand-made zram and cache trim with its own; the trim only on WSL', async () => {
  const { calls, files, plan, service } = hostWith({ timer: false });
  for (const f of [
    files.handZramService,
    files.handZramScript,
    files.handTrimTimer,
    files.handTrimService,
    files.handTrimScript,
  ]) {
    writeFileSync(f, 'x\n');
  }
  await Effect.runPromise(service.ensureCacheTrim(plan(false), false));
  expect(calls).toEqual([]);
  await Effect.runPromise(service.ensureZram(plan(false), true));
  await Effect.runPromise(service.ensureCacheTrim(plan(false), true));
  for (const f of Object.entries(files).filter(([k]) => /^hand(Zram|Trim)/.test(k))) {
    expect(existsSync(f[1])).toBe(false);
  }
  expect(readFileSync(files.zramScript, 'utf8')).toBe(guards.zramScript(32 * 2 ** 30, true));
  expect(readFileSync(files.trimScript, 'utf8')).toBe(guards.trimScript());
  expect(calls).toEqual([
    ['systemctl', 'disable', '--now', 'homelab-zram.service'],
    ['systemctl', 'daemon-reload'],
    ['systemctl', 'enable', '--now', 'agentlab-zram.service'],
    ['systemctl', 'disable', '--now', 'homelab-cache-trim.timer'],
    ['systemctl', 'daemon-reload'],
    ['systemctl', 'enable', '--now', 'agentlab-cache-trim.timer'],
  ]);
  calls.length = 0;
  OUT.changes = [];
  await Effect.runPromise(service.ensureZram(plan(false), true));
  await Effect.runPromise(service.ensureCacheTrim(plan(false), true));
  expect(calls).toEqual([]);
  expect(OUT.changes).toEqual([]);
});

test('the reservation replaces the set-property drop-in with agentlab’s and applies it now', async () => {
  const { calls, files, plan, service } = hostWith({ timer: true });
  writeFileSync(files.handReserve, '[Slice]\nMemoryLow=6442450944\n');
  await Effect.runPromise(service.ensureReserve(plan(false)));
  expect(existsSync(files.handReserve)).toBe(false);
  expect(readFileSync(files.reserve, 'utf8')).toBe(guards.reserve());
  expect(calls).toEqual([
    ['systemctl', 'daemon-reload'],
    ['systemctl', 'set-property', '--runtime', 'system.slice', 'MemoryLow=6G'],
  ]);
  calls.length = 0;
  await Effect.runPromise(service.ensureReserve(plan(false)));
  expect(calls).toEqual([]);
});

test('a Linux host gets the watchdog (softdog without a device); WSL is left to the Windows watchdog', async () => {
  const { calls, files, plan, service } = hostWith({ timer: true, watchdog: false });
  await Effect.runPromise(service.ensureWatchdog(plan(false), true));
  expect(calls).toEqual([]);
  expect(OUT.changes).toEqual([]);
  await Effect.runPromise(service.ensureWatchdog(plan(false), false));
  expect(readFileSync(files.watchdog, 'utf8')).toContain('RuntimeWatchdogSec=30s');
  expect(readFileSync(files.softdog, 'utf8')).toBe(guards.SOFTDOG);
  expect(calls).toEqual([
    ['modprobe', 'softdog'],
    ['systemctl', 'daemon-reexec'],
  ]);
  calls.length = 0;
  await Effect.runPromise(service.ensureWatchdog(plan(false), false));
  expect(calls).toEqual([]);
});

test('doctor checks each safeguard and the nightly backups', async () => {
  const data = join(dir, 'data');
  const c = {
    ...cfg,
    data,
    backups: { enabled: true, keep_days: 14, time: '03:30' },
    storage: { budget: '100G' },
  } as unknown as Cluster;
  const seen: Record<string, string> = {
    [guards.files.script]: guards.script(c),
    [guards.files.journald]: guards.journald(),
    [guards.files.dockerDaemon]: guards.daemonJson('{}', '8GB') ?? '',
    [guards.files.fstrimLog]: `${Math.floor(Date.now() / 1000)} ok; /: 1 GiB trimmed\n`,
    [earlyoom.files.config]: earlyoom.render(),
    '/proc/swaps': 'Filename Type Size Used Priority\n/dev/zram0 partition 8388604 286244 100\n',
    '/sys/block/zram0/comp_algorithm': 'lzo [lzo-rle] zstd\n',
    '/sys/block/zram0/mm_stat': '283291648 86775968 93200384 0 1572605952 607 111881 365 56587\n',
  };
  const { safeguards, storage } = doctorWith({
    util: { isRoot: Effect.succeed(true) },
    probe: {
      active: () => Effect.succeed(true),
      isWsl: Effect.succeed(false),
      show: (_unit, prop) => Effect.succeed(prop === 'MemoryLow' ? '6442450944' : '30s'),
      read: (path) => Effect.succeed(seen[path]),
    },
  });
  const checks = new Checks();
  await Effect.runPromise(safeguards.safeguards(c, checks));
  expect(checks.items.filter((i) => !i.ok)).toEqual([]);
  expect(checks.items.map((i) => i.id)).toEqual([
    'earlyoom',
    'autoheal',
    'services-reserve',
    'zram',
    'journald',
    'buildkit-gc',
    'fstrim',
    'watchdog',
  ]);
  expect(checks.items.find((i) => i.id === 'zram')?.message).toBe(
    'zram0: 8.0 GiB compressed swap on (lzo-rle), holding 270 MiB in 83 MiB',
  );

  const today = new Date('2026-12-05T12:00:00Z');
  const none = new Checks();
  await Effect.runPromise(storage.backups(c, none, today));
  expect(none.items[0]).toMatchObject({ id: 'backups', ok: false, severity: 'warning' });
  mkdirSync(join(data, 'backups', '2026-12-05'), { recursive: true });
  const fresh = new Checks();
  await Effect.runPromise(storage.backups(c, fresh, today));
  expect(fresh.items[0]).toMatchObject({ id: 'backups', ok: true });
  expect(fresh.items[0]?.message).toContain('2026-12-05');
  expect(fresh.items[1]).toMatchObject({ id: 'backups-size', ok: true });
  expect(fresh.items[1]?.message).toContain('of their 3.2 GB cap (1 set)');
});

test('doctor says what it saw: no zram swap, a hand-made one, and the cache trim’s last run and release', async () => {
  const units = new Set(['agentlab-cache-trim.timer']);
  const files: Record<string, string> = { '/proc/swaps': 'Filename Type Size Used Priority\n' };
  const props: Record<string, string> = {};
  const { safeguards } = doctorWith({
    probe: {
      active: (unit) => Effect.succeed(units.has(unit)),
      read: (path) => Effect.succeed(files[path]),
      show: (_unit, prop) => Effect.succeed(props[prop] ?? ''),
    },
  });
  const check = async (run: (c: Checks) => Effect.Effect<void, unknown>): Promise<{ ok: boolean; message: string }> => {
    const c = new Checks();
    await Effect.runPromise(run(c));
    return { ok: c.items[0]?.ok ?? false, message: c.items[0]?.message ?? '' };
  };
  expect(await check(safeguards.zram)).toEqual({
    ok: false,
    message: 'no zram swap is on (agentlab-zram.service is not active)',
  });
  files['/proc/swaps'] += '/zram0 partition 8388604 0 100\n';
  expect((await check(safeguards.zram)).ok).toBe(false);
  expect((await check(safeguards.zram)).message).toEndWith('but not from agentlab-zram.service');
  units.add('agentlab-zram.service');
  expect((await check(safeguards.zram)).ok).toBe(true);

  files['/proc/uptime'] = '3600.5 100.0\n';
  props['ExecMainExitTimestampMonotonic'] = String(3000 * 1e6);
  props['ExecMainStatus'] = '0';
  files[guards.files.trimLog] =
    '2026-12-05 01:20:39 cache 8528 MB -> 3336 MB: released 5192 MB\n2026-12-05 01:37:06 cache 15592 MB -> 3667 MB: released 11925 MB\n';
  expect(await check(safeguards.cacheTrim)).toEqual({
    ok: true,
    message:
      'agentlab-cache-trim.timer is active: last ran 10 min ago (exit 0); last released 11925 MB at 2026-12-05 01:37:06 (cache 15592 -> 3667 MB)',
  });
  props['ExecMainExitTimestampMonotonic'] = String(600 * 1e6); // 50 minutes ago: the timer stopped firing
  expect((await check(safeguards.cacheTrim)).ok).toBe(false);
  props['ExecMainExitTimestampMonotonic'] = '0';
  delete files[guards.files.trimLog];
  expect(await check(safeguards.cacheTrim)).toEqual({
    ok: false,
    message: `agentlab-cache-trim.timer is active: has not run since boot (up 60 min; first run 10 min after boot); no release logged yet in ${guards.files.trimLog}`,
  });
});

test('a dry run on a hand-made host says each step and does nothing', async () => {
  const { calls, files, plan, service } = hostWith({ timer: false });
  writeFileSync(files.handTimer, '[Timer]\n');
  writeFileSync(files.handReserve, '[Slice]\n');
  writeFileSync(files.handZramService, '[Service]\n');
  writeFileSync(files.handTrimTimer, '[Timer]\n');
  await Effect.runPromise(service.ensure(resolve(), plan(true), true));
  expect(calls).toEqual([]);
  expect(existsSync(files.handTimer)).toBe(true);
  expect(existsSync(files.handZramService)).toBe(true);
  expect(existsSync(files.script)).toBe(false);
  expect(OUT.changes.map((c) => [c.change.split(' (')[0]?.split(':')[0], c.done])).toEqual([
    ['replace the hand-made homelab-autoheal timer with agentlab-autoheal', false],
    [`write ${files.script}`, false],
    [`write ${files.service}`, false],
    [`write ${files.timer}`, false],
    ['reload systemd', false],
    ['enable and start agentlab-autoheal.timer', false],
    [`remove ${files.handReserve}`, false],
    [`write ${files.reserve}`, false],
    ['reload systemd and apply MemoryLow=6G to system.slice now', false],
    ['replace the hand-made homelab-zram swap with agentlab-zram', false],
    [`write ${files.zramScript}`, false],
    [`write ${files.zramService}`, false],
    ['reload systemd', false],
    ['enable and start agentlab-zram.service', false],
    ['replace the hand-made homelab-cache-trim timer with agentlab-cache-trim', false],
    [`write ${files.trimScript}`, false],
    [`write ${files.trimService}`, false],
    [`write ${files.trimTimer}`, false],
    ['reload systemd', false],
    ['enable and start agentlab-cache-trim.timer', false],
    [`write ${files.journald}`, false],
    ['restart systemd-journald', false],
    [`set BuildKit's GC in ${files.dockerDaemon}`, false],
    [`write ${files.fstrimScript}`, false],
    [`write ${files.fstrimService}`, false],
    [`write ${files.fstrimTimer}`, false],
    ['reload systemd', false],
    ['enable and start agentlab-fstrim.timer', false],
  ]);
  expect(existsSync(files.journald)).toBe(false);
  expect(existsSync(files.dockerDaemon)).toBe(false);
});

test('the journal is capped at 500M: a hand-made size drop-in is replaced, journald restarts only for a new limit', async () => {
  const { calls, files, plan, service } = hostWith({ timer: true });
  writeFileSync(files.handJournald, '[Journal]\nSystemMaxUse=500M\n');
  await Effect.runPromise(service.ensureJournald(plan(false)));
  expect(existsSync(files.handJournald)).toBe(false);
  expect(readFileSync(files.journald, 'utf8')).toBe(guards.journald());
  expect(calls).toEqual([]); // the limit it had already
  await Effect.runPromise(service.ensureJournald(plan(false)));
  expect(calls).toEqual([]);
  writeFileSync(files.journald, '[Journal]\nSystemMaxUse=4G\n');
  await Effect.runPromise(service.ensureJournald(plan(false)));
  expect(calls).toEqual([['systemctl', 'restart', 'systemd-journald']]);
  // one that sets more than the size is the admin's: left, with a warning when it would outrank ours
  writeFileSync(files.handJournald, '[Journal]\nSystemMaxUse=2G\nStorage=persistent\n');
  await Effect.runPromise(service.ensureJournald(plan(false)));
  expect(existsSync(files.handJournald)).toBe(true);
  expect(OUT.warnings.join('\n')).toContain('outranks');
});

test("BuildKit's GC is set in daemon.json at the build cache's cap, every other setting kept, Docker never restarted", async () => {
  const { calls, files, plan, service } = hostWith({ timer: true });
  const c = resolve();
  const live = {
    'log-driver': 'json-file',
    runtimes: { 'sysbox-runc': { path: '/usr/bin/sysbox-runc' } },
    dns: ['1.1.1.1'], // what setup merged in for containers' names: the GC's merge keeps it, as setup's keeps the GC's
    builder: { gc: { enabled: true, defaultKeepStorage: '10GB' } },
  };
  writeFileSync(files.dockerDaemon, JSON.stringify(live, null, 2));
  expect(guards.keepStorage(4 * 2 ** 30)).toBe('4GB');
  expect(guards.keepStorage(2 ** 30 + 2 ** 29)).toBe('1536MB');
  await Effect.runPromise(service.ensureBuildkitGc(c, plan(false)));
  const got = JSON.parse(readFileSync(files.dockerDaemon, 'utf8')) as Record<string, unknown>;
  expect(got).toEqual({ ...live, builder: { gc: { enabled: true, defaultKeepStorage: '8GB' } } });
  expect(calls).toEqual([]);
  OUT.changes = [];
  await Effect.runPromise(service.ensureBuildkitGc(c, plan(false)));
  expect(OUT.changes).toEqual([]);
  writeFileSync(files.dockerDaemon, '{ not json');
  await Effect.runPromise(service.ensureBuildkitGc(c, plan(false)));
  expect(readFileSync(files.dockerDaemon, 'utf8')).toBe('{ not json');
  expect(OUT.warnings.join('\n')).toContain('is not valid JSON');
});

test("the daily trim covers / and agentlab's disks, and logs each run", async () => {
  const { service } = hostWith({ timer: true });
  const c = resolve(BASE, { storage__pool_size: '50G' });
  const paths = await Effect.runPromise(service.trimPaths(c));
  expect(paths).toEqual(['/', '/srv/agentlab/agents']);
  expect(guards.fstrimService()).toContain('Slice=agentlab.slice');
  expect(guards.fstrimService()).toContain('MemorySwapMax=0');
  expect(guards.fstrimTimer()).toContain('OnUnitActiveSec=1d');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'mountpoint'), `#!/bin/bash\n[ "$2" = / ]\n`);
  writeFileSync(join(bin, 'fstrim'), '#!/bin/bash\necho "$2: 1.5 GiB (1610612736 bytes) trimmed on /dev/sde"\n');
  for (const f of ['mountpoint', 'fstrim']) chmodSync(join(bin, f), 0o755);
  const log = join(dir, 'fstrim.log');
  writeFileSync(join(dir, 'fstrim'), guards.fstrimScript(paths).replaceAll(guards.files.fstrimLog, log));
  const p = Bun.spawnSync(['bash', join(dir, 'fstrim')], {
    env: { ...process.env, PATH: `${bin}:${process.env['PATH']}` },
  });
  expect(p.exitCode).toBe(0);
  expect(readFileSync(log, 'utf8')).toMatch(/^\d+ ok; \/: 1\.5 GiB \(1610612736 bytes\) trimmed on \/dev\/sde\n$/);
});

test('doctor checks the journal, BuildKit’s GC and that the trim ran ok in the last 2 days', async () => {
  const c = resolve();
  const units = new Set([`${guards.FSTRIM}.timer`]);
  const now = 1_800_000_000;
  const files: Record<string, string> = {
    [guards.files.journald]: guards.journald(),
    [guards.files.dockerDaemon]: '{"builder": {"gc": {"enabled": true, "defaultKeepStorage": "8GB"}}}',
    [guards.files.fstrimLog]: `${now - 3600} ok; /: 1 GiB trimmed\n`,
    '/proc/uptime': '7200.0 1.0\n',
  };
  const { safeguards } = doctorWith({
    util: { now: Effect.succeed(now) },
    probe: { active: (unit) => Effect.succeed(units.has(unit)), read: (path) => Effect.succeed(files[path]) },
  });
  const checks = async (): Promise<Record<string, boolean>> => {
    const ch = new Checks();
    await Effect.runPromise(safeguards.diskGuards(c, ch));
    return Object.fromEntries(ch.items.map((i) => [i.id, i.ok]));
  };
  expect(await checks()).toEqual({ journald: true, 'buildkit-gc': true, fstrim: true });
  files[guards.files.dockerDaemon] = '{"builder": {"gc": {"enabled": true, "defaultKeepStorage": "10GB"}}}';
  files[guards.files.fstrimLog] += `${now - 3 * 86400} ok; /: 1 GiB trimmed\n`;
  delete files[guards.files.journald];
  expect(await checks()).toEqual({ journald: false, 'buildkit-gc': false, fstrim: false });
  files[guards.files.fstrimLog] = `${now - 60} failed; /: fstrim: the discard operation is not supported\n`;
  expect((await checks())['fstrim']).toBe(false);
});
