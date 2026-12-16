// agentlab's Windows tasks on a WSL host: their scripts written into WINDOWS_DATA, both tasks registered and started,
// the hand-made ones retired, and the disk's compaction asked for. Problems only warn, they never stop an apply.
import { replaceFile } from '@agentlab/platform/files/safe';
import { COMPACT_AFTER, writeCompactRequest } from '@agentlab/platform/storage/wsl';
import { Context, Effect, Layer } from 'effect';
import { accessSync, constants, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Cluster } from '@/core/config.ts';
import { REPO, Util, type Failed, type Plan, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import { Verified, type VerifiedApi } from '@/core/verified.ts';
import { HostAgentFilesService, type HostAgentFiles } from '@/features/host-agent/index.ts';
import { StorageDisksService, type StorageDisks } from '@/features/storage/index.ts';
import {
  BOOT_TASK,
  COMPACT_REQUEST,
  diskCapOf,
  full,
  linuxPath,
  MNT,
  parseTasks,
  POWERSHELL,
  quote,
  registerCommand,
  removeCommand,
  RETIRED_AUTOSTART,
  same,
  scriptsOf,
  splitTask,
  STALE_FIX,
  TASK_PATH,
  taskScript,
  tasksCommand,
  WATCHDOG_EVERY_MIN,
  WATCHDOG_TASK,
  WINDOWS_DATA,
  WSL_VERIFIED,
  type Script,
  type Task,
} from './utils/wslhost.ts';

type Failure = Failed | TimeoutExpired;

const TEMPLATES = join(REPO, 'host', 'wsl');

// What it asks the machine
export interface WslHost {
  readonly isWsl: Effect.Effect<boolean>;
  readonly canRun: (path: string) => Effect.Effect<boolean>;
  readonly mnt: Effect.Effect<string>; // where WSL mounts the Windows drives
  // a script written to its Windows folder (no modes or owners to keep); the error is the file system's
  readonly write: (script: Script) => Effect.Effect<void, NodeJS.ErrnoException>;
  // the distro name WSL gave its /init (beside systemd), which services started by systemd don't inherit
  readonly initDistro: Effect.Effect<string>;
  // the distro's own disk as Linux sees it: the block device mounted at / (its size is the vhdx's virtual size)
  readonly rootDisk: Effect.Effect<{ size: number; used: number } | null>;
  // hand freed blocks back to the disks below (the pool's loop image, then the vhdx), so compacting reclaims them
  readonly trim: Effect.Effect<void, Failure>;
  // [exit code, output] of a Windows PowerShell command, started from C:\ (WSL can't start a Windows program in a folder
  // whose \\wsl.localhost path is too long for Windows)
  readonly ps: (command: string, timeout?: number) => Effect.Effect<[number, string], Failure>;
}

export interface SafeguardsWslhost {
  readonly host: WslHost;
  readonly isWsl: Effect.Effect<boolean>;
  // This distro's name: WSL sets it for commands started from Windows and for init; the last one found is remembered.
  readonly distro: (cfg: Cluster, save?: boolean) => Effect.Effect<string>;
  readonly ps: (command: string, timeout?: number) => Effect.Effect<[number, string], Failure>;
  readonly diskCap: (cfg: Cluster) => Effect.Effect<{ bytes: number; held: string }>;
  readonly scripts: (cfg: Cluster, name: string) => Effect.Effect<Script[]>;
  // The tasks that exist of these ('\Folder\Name'), and whether this session may register boot tasks (admin).
  readonly tasks: (names: string[]) => Effect.Effect<{ admin: boolean; tasks: Task[] }, Failure>;
  // Generate the scripts, register both tasks, start the boot task, then retire the hand-made ones and the earlier
  // \agentlab\Autostart (only once agentlab's keepalive runs).
  readonly ensure: (cfg: Cluster, plan: Plan) => Effect.Effect<void, Failure>;
  // Unregister agentlab's tasks and delete their scripts (the logs and watchdog events stay). A running boot task is
  // not stopped: its keepalive ends with the next WSL shutdown.
  readonly remove: (plan: Plan, why: string) => Effect.Effect<void, Failure>;
  // After a cleanup that freed at least COMPACT_AFTER: trim, then ask the boot task to compact the distro's disk at
  // [wsl] compact_time, so Windows gets the space back. -> whether it asked.
  readonly requestCompaction: (cfg: Cluster, freed: number, what: string) => Effect.Effect<boolean, Failure>;
}

const liveHost = (util: UtilApi, disks: Pick<StorageDisks, 'usage'>): WslHost => ({
  isWsl: Effect.map(util.readText('/proc/version'), (text) => (text ?? '').toLowerCase().includes('microsoft')),
  canRun: (path) =>
    Effect.sync(() => {
      try {
        accessSync(path, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    }),
  mnt: Effect.succeed(MNT),
  initDistro: Effect.sync(() => {
    for (const pid of readdirSync('/proc').filter((x) => /^\d+$/.test(x) && Number(x) < 100)) {
      try {
        if (readFileSync(`/proc/${pid}/comm`, 'utf8').trim() !== 'init') continue;
        const env = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
        const name = env.find((x) => x.startsWith('WSL2_DISTRO_NAME='))?.slice('WSL2_DISTRO_NAME='.length);
        if (name) return name;
      } catch {
        // gone, or not ours to read
      }
    }
    return '';
  }),
  rootDisk: Effect.gen(function* reading() {
    const source = ((yield* util.readText('/proc/mounts')) ?? '')
      .split('\n')
      .map((l) => l.split(' '))
      .findLast((f) => f[1] === '/')?.[0];
    const sectors = Number(
      (yield* util.readText(`/sys/class/block/${(source ?? '').replace(/^\/dev\//, '')}/size`)) ?? 0,
    );
    const fs = yield* disks.usage('/');
    return source && sectors && fs ? { size: sectors * 512, used: fs.used } : null;
  }),
  write: (s) =>
    Effect.try({
      try: () => {
        mkdirSync(dirname(s.path), { recursive: true });
        writeFileSync(s.path, s.text); // a Windows drive: no modes or owners to keep
      },
      catch: (error) => error as NodeJS.ErrnoException,
    }),
  trim: Effect.asVoid(util.run(['fstrim', '-a'], { check: false, timeout: 600 })),
  ps: (command, timeout = 120) =>
    util.run([POWERSHELL, '-NoProfile', '-NonInteractive', '-Command', command], {
      check: false,
      timeout,
      cwd: '/mnt/c',
    }),
});

export class SafeguardsWslhostService extends Context.Service<SafeguardsWslhostService, SafeguardsWslhost>()(
  'agentlab/safeguards/SafeguardsWslhostService',
) {
  static host = liveHost;

  static make(
    util: UtilApi,
    verified: VerifiedApi,
    host: WslHost,
    hostAgentFiles: Pick<HostAgentFiles, 'diff'>,
  ): SafeguardsWslhost {
    const linux = (windows: string): Effect.Effect<string> => Effect.map(host.mnt, (mnt) => linuxPath(windows, mnt));

    const distro = (cfg: Cluster, save = true): Effect.Effect<string> =>
      Effect.gen(function* naming() {
        const saved = join(cfg.data, 'state', 'wsl-distro');
        for (const name of [process.env['WSL_DISTRO_NAME'] ?? '', yield* host.initDistro]) {
          if (!/^[\w.-]+$/.test(name)) continue;
          if (save) yield* util.writeIfChanged(saved, `${name}\n`);
          return name;
        }
        return ((yield* util.readText(saved)) ?? '').trim();
      });

    const diskCap = (cfg: Cluster): Effect.Effect<{ bytes: number; held: string }> =>
      Effect.map(host.rootDisk, (disk) => diskCapOf(cfg, disk));

    const scripts = (cfg: Cluster, name: string): Effect.Effect<Script[]> =>
      Effect.gen(function* scripting() {
        const bytes = (yield* diskCap(cfg)).bytes;
        const mnt = yield* host.mnt;
        return yield* Effect.sync(() =>
          scriptsOf(cfg, name, bytes, (file) => readFileSync(join(TEMPLATES, file), 'utf8'), mnt),
        );
      });

    const tasks = (names: string[]): Effect.Effect<{ admin: boolean; tasks: Task[] }, Failure> =>
      Effect.gen(function* listing() {
        const [rc, out] = yield* host.ps(tasksCommand(names));
        return yield* Effect.sync(() => parseTasks(rc, out));
      });

    const differs = (s: Script): Effect.Effect<boolean> => Effect.map(util.readText(s.path), (text) => text !== s.text);

    // Write a script; false when Windows refuses it: C:\ProgramData\agentlab takes writes from Administrators and SYSTEM
    // only, and WSL has admin rights only when the elevated boot task started it.
    const writeScript = (s: Script): Effect.Effect<boolean> =>
      host.write(s).pipe(
        Effect.map(() => true),
        Effect.catch((error) =>
          ['EACCES', 'EPERM'].includes(error.code ?? '') ? Effect.succeed(false) : Effect.die(error),
        ),
      );

    const showDiff = (plan: Plan, s: Script): Effect.Effect<void, Failure> =>
      Effect.gen(function* showing() {
        if (!plan.dry) return;
        const text = yield* hostAgentFiles.diff(s.path, s.text);
        for (const line of text.split('\n')) yield* util.say(`      ${line}`);
      });

    // Rename a hand-made file to <name>.retired, unless that is already done.
    const retireFile = (windows: string, plan: Plan): Effect.Effect<void, Failure> =>
      Effect.gen(function* retiring() {
        const path = yield* linux(windows);
        if (!path || !(yield* util.exists(path))) return;
        const kept = `${path}.retired`;
        if (yield* util.exists(kept)) {
          yield* util.warn(`not retiring ${windows}: ${windows}.retired already exists`);
          return;
        }
        yield* plan.change(
          `keep ${windows} as ${windows}.retired`,
          null,
          Effect.sync(() => {
            replaceFile(path, kept);
          }),
        );
      });

    const remove = (plan: Plan, why: string): Effect.Effect<void, Failure> =>
      Effect.gen(function* removing() {
        if (!(yield* host.isWsl) || !(yield* host.canRun(POWERSHELL))) return;
        const names = [full(BOOT_TASK), full(WATCHDOG_TASK), full(RETIRED_AUTOSTART)];
        const found = (yield* tasks(names)).tasks.map((t) => `${t.path}${t.name}`);
        for (const n of found) {
          yield* plan.change(
            `remove the ${n} task (${why})`,
            null,
            Effect.gen(function* unregistering() {
              const [path, name] = splitTask(n);
              const [rc, out] = yield* host.ps(
                `Unregister-ScheduledTask -TaskPath ${quote(path)} -TaskName ${quote(name)} -Confirm:$false -ErrorAction Stop`,
              );
              if (rc) yield* util.warn(`could not remove ${n}: ${out.trim().slice(0, 300)}`);
            }),
          );
        }
        for (const file of ['boot.ps1', 'watchdog.ps1', 'watchdog.state', 'boot.up', 'compact.request']) {
          const path = yield* linux(`${WINDOWS_DATA}\\${file}`);
          if (!(yield* util.exists(path))) continue;
          yield* plan.change(
            `delete ${WINDOWS_DATA}\\${file}`,
            null,
            Effect.sync(() => {
              rmSync(path, { force: true });
            }),
          );
        }
      });

    const ensure = (cfg: Cluster, plan: Plan): Effect.Effect<void, Failure> =>
      Effect.gen(function* ensuring() {
        if (!(yield* host.isWsl) || !(yield* host.canRun(POWERSHELL))) return;
        if (!cfg.wsl_autostart) {
          yield* remove(plan, '[cluster] wsl_autostart = false');
          return;
        }
        const name = yield* distro(cfg, !plan.dry);
        if (!name) {
          yield* util.warn('WSL boot task: run agentctl apply once from a WSL terminal so it learns the distro name');
          return;
        }
        const want = yield* scripts(cfg, name);
        const held = (yield* diskCap(cfg)).held;
        if (held) yield* util.warn(held);
        const [boot, watchdog] = want;
        if (!boot) return;
        const ours = [full(BOOT_TASK), full(WATCHDOG_TASK)];
        const old = [full(RETIRED_AUTOSTART), ...cfg.wsl.retire_tasks];
        // the task list takes a PowerShell start (seconds): skipped while a run found these scripts and tasks in order
        const inOrder = yield* verified.keyOf(
          want.map((s) => s.text),
          old,
          cfg.wsl.retire_files,
        );
        if (!plan.dry) {
          let current = true;
          for (const s of want) if (yield* differs(s)) current = false;
          if (current && (yield* verified.fresh(cfg, WSL_VERIFIED, inOrder))) return;
        }
        const now = yield* tasks([...ours, ...old]);
        const find = (n: string): Task | undefined => now.tasks.find((t) => `${t.path}${t.name}` === n);

        const stale: Script[] = [];
        for (const s of want) {
          if (!(yield* differs(s))) continue;
          yield* plan.change(
            `write ${s.windows}`,
            null,
            Effect.gen(function* writing() {
              if (!(yield* writeScript(s))) stale.push(s);
            }),
          );
          yield* showDiff(plan, s);
        }
        if (stale.length) {
          yield* util.warn(
            `the WSL task scripts are out of date (${stale.map((s) => s.windows).join(', ')}): ${WINDOWS_DATA} takes writes ` +
              `only with Windows admin rights, and this session has none. The tasks keep their current scripts. To update ` +
              `them: ${STALE_FIX}`,
          );
          for (const s of stale) {
            if (yield* util.exists(s.path)) continue;
            yield* util.warn(
              'a script that is not there yet is needed before its task can be registered: nothing was registered',
            );
            return;
          }
        }
        const register: string[] = [];
        if (!same(find(full(BOOT_TASK)), boot, 'boot')) {
          yield* plan.change(
            `register the ${full(BOOT_TASK)} task for ${name} (at Windows startup; runs ${boot.windows})`,
          );
          register.push(registerCommand(BOOT_TASK, boot, true));
        }
        if (watchdog && !same(find(full(WATCHDOG_TASK)), watchdog, 'schedule')) {
          yield* plan.change(
            `register the ${full(WATCHDOG_TASK)} task (every ${String(WATCHDOG_EVERY_MIN)} min; runs ${watchdog.windows})`,
          );
          register.push(registerCommand(WATCHDOG_TASK, watchdog, false));
        }
        if (!watchdog && find(full(WATCHDOG_TASK))) {
          yield* plan.change(`remove the ${full(WATCHDOG_TASK)} task ([wsl] watchdog = false)`);
          register.push(removeCommand(full(WATCHDOG_TASK), true));
        }
        const retiring = old.map(find).filter((t): t is Task => t !== undefined);
        const bootState = find(full(BOOT_TASK))?.state;
        const start = register.length > 0 || bootState !== 'Running';
        if (start && bootState !== 'Disabled') {
          yield* plan.change(
            retiring.length
              ? `start ${full(BOOT_TASK)} and wait up to 3 min for its keepalive, so WSL stays up while the old tasks go`
              : `start ${full(BOOT_TASK)}`,
          );
        }
        for (const t of retiring) {
          const script = taskScript(t);
          yield* plan.change(
            `disable, stop and remove the ${t.path}${t.name} task (${t.state.toLowerCase()}${script ? `; runs ${script}` : ''})`,
          );
        }
        const files = [...new Set([...retiring.map(taskScript).filter(Boolean), ...cfg.wsl.retire_files])];
        if (plan.dry) {
          for (const f of files) yield* retireFile(f, plan);
          if (!now.admin && (register.length || retiring.length)) {
            yield* util.warn(
              'registering at Windows startup and removing the old tasks needs Windows admin: run apply from an elevated WSL terminal',
            );
          }
          return;
        }
        if (!register.length && !start && !retiring.length) {
          for (const f of cfg.wsl.retire_files) yield* retireFile(f, plan);
          if (!stale.length) yield* verified.record(cfg, WSL_VERIFIED, inOrder);
          return;
        }
        if (retiring.length && !now.admin) {
          yield* util.warn(
            `not replacing ${retiring.map((t) => t.path + t.name).join(', ')}: that needs Windows admin. Run ` +
              '`sudo agentctl apply` once from a WSL terminal opened as administrator',
          );
          return;
        }
        const bootTask = `-TaskPath ${quote(TASK_PATH)} -TaskName ${quote(BOOT_TASK)}`;
        const [rc, out] = yield* host.ps(
          '$ErrorActionPreference = "Stop"; $me = "$env:USERDOMAIN\\$env:USERNAME"; ' +
            '$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(' +
            '[Security.Principal.WindowsBuiltInRole]::Administrator); ' +
            register.join('') +
            `$up = ${quote(`${WINDOWS_DATA}\\boot.up`)}; $since = (Get-Date).ToUniversalTime().AddSeconds(-5); ` +
            // a running copy of an older boot script keeps the distro up; the new one takes over from the next boot
            `$started = $false; if ((Get-ScheduledTask ${bootTask}).State -eq 'Ready') { ` +
            `Start-ScheduledTask ${bootTask}; $started = $true; 'started' }; ` +
            (retiring.length
              ? // the old tasks go only once agentlab's keepalive holds the distro up (boot.up written since the start)
                '$ready = $false; for ($i = 0; $i -lt 90 -and -not $ready; $i++) { ' +
                'if (Test-Path $up) { $at = [datetime]::Parse((Get-Content $up -Raw).Trim()).ToUniversalTime(); ' +
                '$ready = -not $started -or $at -ge $since }; if (-not $ready) { Start-Sleep 2 } }; ' +
                "if (-not $ready) { 'keepalive not up'; return }; 'keepalive up'; " +
                retiring.map((t) => removeCommand(`${t.path}${t.name}`, true)).join('')
              : ''),
          300,
        );
        const lines = out.split('\n').map((l) => l.trim());
        for (const l of lines.filter((x) => /^(registered|removed|started|keepalive)/.test(x))) {
          yield* util.say(`  ${l}`);
        }
        if (rc !== 0) {
          yield* util.warn(`the WSL boot tasks: ${out.trim().slice(-400)}`);
          return;
        }
        if (lines.includes('keepalive not up')) {
          yield* util.warn(
            `${full(BOOT_TASK)} did not start its keepalive within 3 min, so the old tasks stay: see ${WINDOWS_DATA}\\boot.log`,
          );
          return;
        }
        if (lines.some((l) => l.endsWith(' sign-in'))) {
          yield* util.warn(
            'the WSL boot tasks start at Windows sign-in: run `sudo agentctl apply` once from a WSL terminal opened as ' +
              'administrator so they start at boot, signed in or not',
          );
        }
        const removed = new Set(lines.filter((l) => l.startsWith('removed ')).map((l) => l.slice('removed '.length)));
        const gone = retiring.filter((t) => removed.has(`${t.path}${t.name}`));
        for (const f of new Set([...gone.map(taskScript).filter(Boolean), ...cfg.wsl.retire_files])) {
          yield* retireFile(f, plan);
        }
      });

    const requestCompaction = (cfg: Cluster, freed: number, what: string): Effect.Effect<boolean, Failure> =>
      Effect.gen(function* requesting() {
        if (freed < COMPACT_AFTER || !cfg.wsl_autostart || cfg.wsl.disk_type === 'fixed' || !(yield* host.isWsl)) {
          return false;
        }
        yield* host.trim;
        const request = yield* linux(COMPACT_REQUEST);
        return yield* Effect.sync(() => writeCompactRequest(freed, what, request, true));
      });

    return { host, isWsl: host.isWsl, distro, ps: host.ps, diskCap, scripts, tasks, ensure, remove, requestCompaction };
  }

  static layer: Layer.Layer<
    SafeguardsWslhostService,
    never,
    Util | Verified | StorageDisksService | HostAgentFilesService
  > = Layer.effect(
    SafeguardsWslhostService,
    Effect.gen(function* made() {
      const util = yield* Util;
      const verified = yield* Verified;
      const disks = yield* StorageDisksService;
      const hostAgentFiles = yield* HostAgentFilesService;
      return SafeguardsWslhostService.of(
        SafeguardsWslhostService.make(util, verified, SafeguardsWslhostService.host(util, disks), hostAgentFiles),
      );
    }),
  );
}
