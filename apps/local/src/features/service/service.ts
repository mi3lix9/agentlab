// Starting is the service: the server and its tunnel always run in the background, under the system's own service
// manager (systemd --user, launchd, the Task Scheduler) so they come back after a restart or a sign-in, or, on a
// Linux without a user systemd, as a process of its own session (setsid) that closing the terminal leaves running.
// Stopping takes the registration away, so a stopped instance stays stopped until it is started again.
import { rm, writeFile, mkdir } from '@agentlab/platform/files/fs';
import { Context, Effect, Layer } from 'effect';
import { existsSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { Programs } from '@/core/programs.ts';
import { RunningStore } from '@/core/running.ts';
import { configDir, logFile, system } from '@/core/utils/paths.ts';
import type { Running } from '@/core/utils/running.ts';
import { ServiceFailed } from './errors.ts';
import { LABEL, launchdPlist, systemdUnit, TASK, windowsTask } from './utils/units.ts';
import {
  kindOn,
  keptEnv,
  launchdDomain,
  LINGER_NOTE,
  NO_SYSTEMD_NOTE,
  plistFile,
  selfCommandOf,
  taskNote,
  unitFile,
  type Kind,
  type Started,
} from './utils/where.ts';

export class ServiceManagerService extends Context.Service<
  ServiceManagerService,
  {
    // Which manager runs it here.
    readonly kind: () => Effect.Effect<Kind>;
    // How to run this program again: the binary itself, or Bun and this script when run from the source.
    readonly selfCommand: () => Effect.Effect<string[]>;
    readonly start: () => Effect.Effect<Started, ServiceFailed>;
    // Waits for the background instance to say it is up (or why not): the first start fetches the server, so allow minutes.
    readonly settled: (since: number, timeoutMs?: number) => Effect.Effect<Running | undefined>;
    // Ends the running instance and takes its registration away; true when something was running.
    readonly stop: () => Effect.Effect<boolean, ServiceFailed>;
  }
>()('agentlab/service/ServiceManagerService', {
  make: Effect.gen(function* making() {
    const programs = yield* Programs;
    const store = yield* RunningStore;

    const failed = (error: { message: string }) => new ServiceFailed({ message: error.message });
    const selfCommand = () => Effect.sync(() => selfCommandOf(Bun.main, existsSync(Bun.main)));
    const powershell = (script: string) =>
      programs.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: 60_000 });

    const kind = () =>
      Effect.gen(function* kindOfIt() {
        const os = system();
        if (os !== 'linux') return kindOn(os, false);
        const shown = yield* programs.run('systemctl', ['--user', 'show-environment'], { timeoutMs: 10_000 });
        return kindOn(os, shown.code === 0);
      });

    // its own session (setsid) on Linux and macOS, no console on Windows; nothing ties it to this terminal
    const detach = Effect.gen(function* detaching() {
      const dir = configDir();
      yield* mkdir(dir, { recursive: true, mode: 0o700 }).pipe(Effect.mapError(failed));
      const [command = process.execPath, ...args] = yield* selfCommand();
      yield* programs.detach(command, [...args, '--foreground'], logFile(dir)).pipe(Effect.mapError(failed));
    });

    const startSystemd = (command: string[]) =>
      Effect.gen(function* startingSystemd() {
        const unit = unitFile();
        yield* mkdir(join(unit, '..'), { recursive: true }).pipe(Effect.mapError(failed));
        yield* writeFile(unit, systemdUnit(command, keptEnv())).pipe(Effect.mapError(failed));
        yield* programs.run('systemctl', ['--user', 'daemon-reload']);
        const r = yield* programs.run('systemctl', ['--user', 'enable', '--now', 'agentlab-local.service']);
        if (r.code !== 0)
          return yield* new ServiceFailed({ message: `systemd would not start it: ${r.out.slice(0, 300)}` });
        // lingering: the user's services run from boot, signed in or not
        const linger = yield* programs.run('loginctl', ['enable-linger', userInfo().username]);
        return { kind: 'systemd', note: linger.code === 0 ? '' : LINGER_NOTE } satisfies Started;
      });

    const startLaunchd = (command: string[]) =>
      Effect.gen(function* startingLaunchd() {
        const plist = plistFile();
        yield* mkdir(join(plist, '..'), { recursive: true }).pipe(Effect.mapError(failed));
        yield* writeFile(plist, launchdPlist(command, keptEnv(), logFile())).pipe(Effect.mapError(failed));
        const domain = launchdDomain();
        yield* programs.run('launchctl', ['bootout', `${domain}/${LABEL}`]);
        const r = yield* programs.run('launchctl', ['bootstrap', domain, plist]);
        if (r.code !== 0)
          return yield* new ServiceFailed({ message: `launchd would not start it: ${r.out.slice(0, 300)}` });
        return { kind: 'launchd', note: '' } satisfies Started;
      });

    const startTask = (command: string[]) =>
      Effect.gen(function* startingTask() {
        const r = yield* powershell(windowsTask(command));
        if (r.code === 0) return { kind: 'task', note: '' } satisfies Started;
        yield* detach;
        return { kind: 'detached', note: taskNote(r.out) } satisfies Started;
      });

    const start = (): Effect.Effect<Started, ServiceFailed> =>
      Effect.gen(function* starting() {
        const k = yield* kind();
        const command = yield* selfCommand();
        if (k === 'systemd') return yield* startSystemd(command);
        if (k === 'launchd') return yield* startLaunchd(command);
        if (k === 'task') return yield* startTask(command);
        yield* detach;
        return { kind: k, note: NO_SYSTEMD_NOTE };
      });

    const settled = (since: number, timeoutMs = 300_000): Effect.Effect<Running | undefined> =>
      Effect.gen(function* settling() {
        const until = Date.now() + timeoutMs;
        while (Date.now() < until) {
          const r = yield* store.read();
          if (r && r.startedAt >= since && r.phase !== 'starting') return r;
          yield* Effect.sleep(500);
        }
        return yield* store.read();
      });

    const kill = (pid: number): Effect.Effect<void> =>
      Effect.gen(function* killing() {
        if (system() === 'windows') {
          yield* programs.run('taskkill', ['/PID', String(pid), '/T', '/F']);
          return;
        }
        const sent = yield* Effect.sync(() => {
          try {
            process.kill(pid, 'SIGTERM');
            return true;
          } catch {
            return false;
          }
        });
        if (!sent) return;
        for (let i = 0; i < 40 && (yield* store.alive(pid)); i += 1) yield* Effect.sleep(250);
        if (yield* store.alive(pid))
          yield* Effect.sync(() => {
            try {
              process.kill(pid, 'SIGKILL');
            } catch {
              // gone since
            }
          });
      });

    const stop = (): Effect.Effect<boolean, ServiceFailed> =>
      Effect.gen(function* stopping() {
        const was = yield* store.current();
        const unit = unitFile();
        if (existsSync(unit)) {
          yield* programs.run('systemctl', ['--user', 'disable', '--now', 'agentlab-local.service']);
          yield* rm(unit, { force: true }).pipe(Effect.mapError(failed));
          yield* programs.run('systemctl', ['--user', 'daemon-reload']);
        }
        if (system() === 'mac' && existsSync(plistFile())) {
          yield* programs.run('launchctl', ['bootout', `${launchdDomain()}/${LABEL}`]);
          yield* rm(plistFile(), { force: true }).pipe(Effect.mapError(failed));
        }
        if (system() === 'windows') {
          yield* powershell(
            `Stop-ScheduledTask -TaskName '${TASK}' -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName '${TASK}' -Confirm:$false -ErrorAction SilentlyContinue`,
          );
        }
        const still = yield* store.current();
        if (still) {
          yield* kill(still.pid);
          yield* store.clear(configDir(), still.pid).pipe(Effect.mapError(failed));
        }
        return Boolean(was);
      });

    return { kind, selfCommand, start, settled, stop };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
