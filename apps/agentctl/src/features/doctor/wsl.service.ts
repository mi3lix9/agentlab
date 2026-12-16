// The checks of a WSL host: agentlab's Windows tasks, and the distro's disk with its compaction.
import { Context, Effect, Layer } from 'effect';
import { errorText, Util, type UtilApi } from '@/core/util.ts';
import type { Cluster } from '@/core/config.ts';
import { SafeguardsWslhostService, wslhost, type SafeguardsWslhost } from '@/features/safeguards/index.ts';
import { diskimages } from '@/features/storage/index.ts';
import type { Checks } from '@/features/stacks/index.ts';
import type { Fails } from '@/core/utils/calling.ts';

const { gib } = diskimages;

export interface DoctorWsl {
  // agentlab's Windows tasks: present, enabled, at boot, their last results, their scripts current, the watchdog's state
  readonly wslTasks: (cfg: Cluster, c: Checks) => Effect.Effect<void, Fails>;
  // the distro's whole disk capped at [storage] budget + [wsl] disk_headroom, and the boot task's last compaction of it
  // (a fixed disk is never resized or compacted)
  readonly wslDisk: (cfg: Cluster, c: Checks) => Effect.Effect<void>;
}

export class DoctorWslService extends Context.Service<DoctorWslService, DoctorWsl>()(
  'agentlab/doctor/DoctorWslService',
) {
  static make(util: UtilApi, wsl: SafeguardsWslhost): DoctorWsl {
    // where a Windows path is, as WSL mounts the drives
    const linux = (windows: string): Effect.Effect<string> =>
      Effect.map(wsl.host.mnt, (mnt) => wslhost.linuxPath(windows, mnt));

    const wslTasks = (cfg: Cluster, c: Checks): Effect.Effect<void, Fails> =>
      Effect.gen(function* tasking() {
        if (!(yield* wsl.host.canRun(wslhost.POWERSHELL))) return;
        const boot = `${wslhost.TASK_PATH}${wslhost.BOOT_TASK}`;
        const watchdog = `${wslhost.TASK_PATH}${wslhost.WATCHDOG_TASK}`;
        const found = (yield* wsl.tasks([boot, watchdog, ...cfg.wsl.retire_tasks])).tasks;
        const find = (n: string): wslhost.Task | undefined => found.find((t) => `${t.path}${t.name}` === n);
        const apply = 'sudo agentctl apply, from a WSL terminal opened as administrator';
        const b = find(boot);
        c.add(
          'wsl-boot',
          b?.state === 'Running' && b.trigger === 'boot',
          b
            ? `WSL boot task: ${b.state.toLowerCase()}, starts at ${b.trigger}`
            : `WSL boot task: ${boot} not registered`,
          b?.trigger !== 'boot'
            ? apply
            : b.state === 'Disabled'
              ? `WSL is kept down on purpose? Enable-ScheduledTask -TaskPath '\\agentlab\\' -TaskName ${wslhost.BOOT_TASK}`
              : `Start-ScheduledTask -TaskPath '\\agentlab\\' -TaskName ${wslhost.BOOT_TASK}; its log: ${wslhost.WINDOWS_DATA}\\boot.log`,
          'warning',
        );
        if (cfg.wsl.watchdog) {
          const w = find(watchdog);
          const age = w?.last_run ? (yield* util.now) - Date.parse(w.last_run) / 1000 : Infinity;
          const runs = w !== undefined && w.state !== 'Disabled' && age < 10 * 60 && w.last_result === 0;
          c.add(
            'wsl-watchdog',
            runs,
            w
              ? `WSL watchdog task: ${w.state.toLowerCase()}, last ran ${w.last_run ? `${Math.round(age / 60)} min ago` : 'never'} (result ${String(w.last_result)})`
              : `WSL watchdog task: ${watchdog} not registered`,
            w && w.state !== 'Disabled' ? `its log: ${wslhost.WINDOWS_DATA}\\watchdog.log` : apply,
            'warning',
          );
          let state = '';
          const stateText = yield* util.readText(wslhost.WATCHDOG_STATE);
          try {
            const s = wslhost.watchdogState(stateText);
            state =
              s.state === 'missing' ? `missing (${String(s.misses)} of ${String(wslhost.WATCHDOG_LIMIT)})` : s.state;
          } catch (error) {
            state = errorText(error);
          }
          // what its last run actually saw: only an answer within 10 minutes shows it really probes
          const saw = ((yield* util.readText(wslhost.WATCHDOG_LAST)) ?? '').trim();
          const sawAt = Date.parse(saw.split(' ')[0] ?? '');
          const sawWhat = saw.slice(saw.indexOf(' ') + 1);
          const probes = sawWhat === 'answered' && Date.now() - sawAt < 10 * 60 * 1000;
          c.add(
            'wsl-watchdog-probe',
            probes,
            saw
              ? `WSL watchdog's last probe: ${sawWhat} at ${saw.split(' ')[0] ?? ''}`
              : "WSL watchdog's last probe: none seen",
            saw ? `its log: ${wslhost.WINDOWS_DATA}\\watchdog.log` : apply,
            'warning',
          );
          const last = wslhost.watchdogEvents(yield* util.readText(wslhost.WATCHDOG_EVENTS)).at(-1);
          c.add(
            'wsl-watchdog-fired',
            true,
            `WSL watchdog: ${state}; ${last ? `last fired ${last.at} (${last.action}: ${last.reason})` : 'never fired'}`,
            '',
            'info',
          );
        }
        const name = yield* wsl.distro(cfg, false);
        const stale: wslhost.Script[] = [];
        if (name) {
          for (const s of yield* wsl.scripts(cfg, name)) {
            if ((yield* util.readText(s.path)) !== s.text) stale.push(s);
          }
        }
        c.add(
          'wsl-scripts',
          !stale.length,
          stale.length
            ? `WSL task scripts out of date: ${stale.map((s) => s.windows).join(', ')} (the tasks run what is there)`
            : 'WSL task scripts current',
          wslhost.STALE_FIX,
          'warning',
        );
        const left = cfg.wsl.retire_tasks.filter((n) => find(n));
        c.add(
          'wsl-retired',
          !left.length,
          left.length ? `hand-made tasks still registered: ${left.join(', ')}` : 'no hand-made WSL tasks left',
          `${apply} (it retires them once agentlab's boot task runs)`,
          'warning',
        );
      });

    const wslDisk = (cfg: Cluster, c: Checks): Effect.Effect<void> =>
      Effect.gen(function* disking() {
        const disk = yield* wsl.host.rootDisk;
        const cap = yield* wsl.diskCap(cfg);
        const log = `its log: ${wslhost.WINDOWS_DATA}\\boot.log`;
        if (cfg.wsl.disk_type === 'fixed') {
          if (disk) {
            const now = `WSL disk: a fixed ${gib(disk.size)}, ${gib(disk.used)} used`;
            c.add(
              'wsl-disk',
              disk.size === cap.bytes,
              disk.size === cap.bytes ? now : `${now}; [storage] budget + [wsl] disk_headroom says ${gib(cap.bytes)}`,
              'a fixed disk is never resized: set [wsl] disk_headroom so the budget plus it matches the disk, or rebuild the disk',
              'warning',
            );
          }
          c.add('wsl-compact', true, 'WSL disk is fixed-size, so it is never compacted', '', 'warning');
          return;
        }
        if (disk) {
          const now = `WSL disk: ${gib(disk.size)}, ${gib(disk.used)} used`;
          c.add(
            'wsl-disk',
            !cap.held && disk.size === cap.bytes,
            cap.held || disk.size === cap.bytes
              ? `${now}${cap.held ? '' : ', capped at [storage] budget + [wsl] disk_headroom'}`
              : `${now}; [storage] budget + [wsl] disk_headroom caps it at ${gib(cap.bytes)}`,
            cap.held ||
              `the boot task resizes it the next time WSL starts (sudo agentctl apply first if the WSL task scripts are ` +
                `out of date, then wsl --shutdown from Windows); ${log}`,
            'warning',
          );
        }
        const last = wslhost.lastCompaction(yield* util.readText(yield* linux(wslhost.COMPACT_LAST)));
        const asked = ((yield* util.readText(yield* linux(wslhost.COMPACT_REQUEST))) ?? '').trim();
        const days = last ? ((yield* util.now) - Date.parse(last.at) / 1000) / 86400 : 0;
        const pending = asked ? `; asked to compact again at ${cfg.wsl.compact_time} (${asked})` : '';
        c.add(
          'wsl-compact',
          !last || (last.ok && days < 8),
          last
            ? `WSL disk last compacted ${last.at} (${last.why}): ${last.ok ? last.detail : `failed: ${last.detail}`}${pending}`
            : `WSL disk not compacted yet: the boot task compacts it weekly at ${cfg.wsl.compact_time}${pending}`,
          last && !last.ok ? log : `the boot task compacts it weekly at ${cfg.wsl.compact_time}; ${log}`,
          'warning',
        );
      });

    return { wslTasks, wslDisk };
  }

  static layer: Layer.Layer<DoctorWslService, never, Util | SafeguardsWslhostService> = Layer.effect(
    DoctorWslService,
    Effect.gen(function* made() {
      return DoctorWslService.of(DoctorWslService.make(yield* Util, yield* SafeguardsWslhostService));
    }),
  );
}
