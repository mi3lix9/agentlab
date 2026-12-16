// A disk's conversion to btrfs as the rest of agentlab sees it: its state file, the moves along CONVERT (each told on the
// hub's feed), and launching the background job (job.service.ts runs it). The states are in utils/convert.ts.
import { Context, Effect, Layer } from 'effect';
import { DEFAULT_PATH, type Cluster } from '@/core/config.ts';
import { Failed, isObject, Plan, Util, type UtilApi } from '@/core/util.ts';
import { moveTo, type IllegalStateError } from '@/core/utils/machine.ts';
import { StorageDisksService, type StorageDisks } from './disks.service.ts';
import { StorageEventsService, type StorageEvents } from './events.service.ts';
import type { Fails } from '@/core/utils/calling.ts';
import {
  CONVERT,
  LAUNCH_WAIT_S,
  lastWords,
  launchCommand,
  line,
  moveEvent,
  pathOf,
  unitName,
  type Launch,
  type Progress,
  type State,
} from './utils/convert.ts';
import type { Unit } from './utils/disks.ts';

type ConvertFails = Fails | IllegalStateError;

export interface StorageConvert {
  // the conversion's saved state; null when there is none
  progress(cfg: Cluster, disk: string): Effect.Effect<Progress | null>;
  // the state saved
  save(cfg: Cluster, disk: string, p: Progress): Effect.Effect<void>;
  // every conversion under way: disk -> [moving along (not stopped, paused or blocked), its line]
  lines(cfg: Cluster): Effect.Effect<Map<string, [boolean, string]>, Fails>;
  // along CONVERT, saved, and told on the hub's feed; anything else fails with IllegalStateError
  move(cfg: Cluster, disk: string, p: Progress, state: State, why?: string): Effect.Effect<void, IllegalStateError>;
  // whether the disk's job runs
  active(disk: string): Effect.Effect<boolean, Fails>;
  // from apply: the background job for an ext4 disk the config wants on btrfs, unless one already runs; whether it came
  // up (null: nothing launched, or a dry run)
  start(cfg: Cluster, u: Unit, plan: Plan, configPath?: string): Effect.Effect<Launch | null, ConvertFails>;
  // `agentctl storage convert <disk> --start` (the hub's Retry): the job started as apply would
  retry(cfg: Cluster, disk: string, configPath: string): Effect.Effect<Launch, ConvertFails>;
  // the job in its own unit, then a look that it came up: the state file leaves starting, or the unit still runs after
  // LAUNCH_WAIT_S. Said either way; one that never came up is paused with the unit's last words
  launch(cfg: Cluster, disk: string, configPath: string): Effect.Effect<Launch, ConvertFails>;
}

export class StorageConvertService extends Context.Service<StorageConvertService, StorageConvert>()(
  'agentlab/storage/StorageConvertService',
) {
  static make(util: UtilApi, disks: StorageDisks, events: StorageEvents): StorageConvert {
    const progress = (cfg: Cluster, disk: string): Effect.Effect<Progress | null> =>
      Effect.map(util.loadJson(pathOf(cfg, disk)), (got) =>
        isObject(got) && typeof got['state'] === 'string' ? (got as unknown as Progress) : null,
      );

    const save = (cfg: Cluster, disk: string, p: Progress): Effect.Effect<void> => util.writeJson(pathOf(cfg, disk), p);

    const active = (disk: string): Effect.Effect<boolean, Fails> =>
      Effect.map(util.run(['systemctl', 'is-active', unitName(disk)], { check: false }), ([, out]) => {
        const state = out.trim();
        return state === 'active' || state === 'activating';
      });

    const move = (
      cfg: Cluster,
      disk: string,
      p: Progress,
      state: State,
      why = '',
    ): Effect.Effect<void, IllegalStateError> =>
      Effect.gen(function* moving() {
        p.state = yield* Effect.try({
          try: () => moveTo(CONVERT, p.state, state),
          catch: (error) => error as IllegalStateError,
        });
        p.at = yield* util.now;
        p.why = why;
        yield* save(cfg, disk, p);
        if (state === 'starting') return; // apply says whether it came up, then the job's own moves follow
        const { title, detail, ok } = moveEvent(disk, state, why);
        yield* events.event(cfg, title, detail, ok);
      });

    const launch = (cfg: Cluster, disk: string, configPath: string): Effect.Effect<Launch, ConvertFails> =>
      Effect.gen(function* launching() {
        let p = yield* progress(cfg, disk);
        if (p === null || p.state === 'done') {
          const at = yield* util.now;
          p = { state: 'starting', at, why: '', data: 0, started: at };
          yield* save(cfg, disk, p); // the hub shows it from now on
        } else if (p.state === 'paused') {
          yield* move(cfg, disk, p, 'starting');
        }
        yield* util.run(['systemctl', 'reset-failed', unitName(disk)], { check: false });
        const [rc, out] = yield* util.run(launchCommand(disk, configPath), { check: false });
        let waited = 0;
        let up = rc === 0;
        while (up && waited < LAUNCH_WAIT_S) {
          const seen = yield* progress(cfg, disk);
          if (seen && seen.state !== 'starting' && seen.state !== 'blocked') break;
          up = yield* active(disk);
          yield* util.sleep(0.5);
          waited += 0.5;
        }
        const now = (yield* progress(cfg, disk)) ?? p;
        if (['copying', 'waiting', 'switching'].includes(now.state) || (up && (yield* active(disk)))) {
          yield* util.say(
            `  ${disk} disk: conversion started: watch it on the hub's Storage page or \`agentctl status\``,
          );
          return { disk, started: true, why: '' };
        }
        let why: string;
        if (now.state === 'blocked') why = `waits for ${now.why} (the next agentctl update installs it)`;
        else if (now.state === 'paused' && now.why) why = now.why;
        else {
          const [, log] = yield* util.run(['journalctl', '-u', unitName(disk), '-n', '6', '--no-pager', '-o', 'cat'], {
            check: false,
          });
          why = lastWords(disk, out, log);
        }
        if (now.state === 'starting') yield* move(cfg, disk, now, 'paused', `the job did not start: ${why}`);
        yield* util.warn(`${disk} disk: conversion did NOT start: ${why}`);
        return { disk, started: false, why };
      });

    const start = (
      cfg: Cluster,
      u: Unit,
      plan: Plan,
      configPath: string = DEFAULT_PATH,
    ): Effect.Effect<Launch | null, ConvertFails> =>
      Effect.gen(function* starting() {
        if (yield* active(u.name)) return null;
        const p = yield* progress(cfg, u.name);
        if (p && ['starting', 'copying', 'waiting', 'switching'].includes(p.state)) {
          yield* move(cfg, u.name, p, 'paused', 'interrupted (the host restarted?)'); // a job that died (a reboot): resumed
        }
        const got = yield* plan.change(
          `convert the ${u.name} disk to btrfs in the background (no stop until its agents are idle)`,
          null,
          launch(cfg, u.name, configPath),
        );
        return isObject(got) ? (got as unknown as Launch) : null;
      });

    return {
      progress,
      save,
      lines: (cfg) =>
        Effect.gen(function* listing() {
          const out = new Map<string, [boolean, string]>();
          const units = yield* disks.units(cfg).pipe(
            Effect.catchIf(
              (error): error is Failed => error instanceof Failed,
              () => Effect.succeed<Unit[]>([]), // sizes it cannot work out: doctor says why
            ),
          );
          for (const u of units) {
            const p = yield* progress(cfg, u.name);
            const running = yield* active(u.name);
            const text = p ? line(p, running) : '';
            if (p && text) out.set(u.name, [running && p.state !== 'paused' && p.state !== 'blocked', text]);
          }
          return out;
        }),
      move,
      active,
      start,
      retry: (cfg, disk, configPath) =>
        Effect.gen(function* retrying() {
          const u = (yield* disks.units(cfg)).find((x) => x.name === disk);
          if (!u) return yield* new Failed(`no disk ${disk}`);
          if ((yield* disks.fsType(u.image)) !== 'ext4')
            return yield* new Failed(`the ${disk} disk is not ext4: nothing to convert`);
          return (
            (yield* start(cfg, u, new Plan(false, util), configPath)) ?? { disk, started: true, why: 'it runs already' }
          );
        }),
      launch,
    };
  }

  static layer: Layer.Layer<StorageConvertService, never, Util | StorageDisksService | StorageEventsService> =
    Layer.effect(
      StorageConvertService,
      Effect.gen(function* made() {
        return StorageConvertService.of(
          StorageConvertService.make(yield* Util, yield* StorageDisksService, yield* StorageEventsService),
        );
      }),
    );
}
