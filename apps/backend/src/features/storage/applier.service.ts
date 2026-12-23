// The host's side: disk usage and the budget. The round's fill alerts (and the cleanup a full disk starts), the
// per-folder breakdown and the budget's measure, each run in a unit of its own by the watcher (usage.json).
import { existsSync } from 'node:fs';
import { availableParallelism, loadavg } from 'node:os';
import { basename } from 'node:path';
import type { Use } from '@agentlab/core/host';
import { emailKey } from '@agentlab/core/person-rules';
import { wide } from '@agentlab/platform/log/wide';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { Context, Effect, Layer } from 'effect';
import { agentsOf, HostContext } from '@/core/host-context.ts';
import { failing, type CheckFailed } from '@/core/errors.ts';
import { now } from '@/core/utils/clock.ts';
import { BUDGET_EVERY_MS, SCAN_DEPTH, SCAN_MIN_BYTES } from '@/core/utils/host-settings.ts';
import { StorageDisksService } from './disks.service.ts';
import { StorageStoredService } from './stored.service.ts';
import {
  alert,
  breakdown,
  cleanedSince,
  lastBudget,
  measureBudget,
  saveUsage,
  scanDue,
  startBudget,
  startScan,
  usageOf,
  wslCleanup,
  type Row,
  type StorageState,
} from './utils/storage.ts';

interface Applier {
  readonly check: (state: StorageState) => Effect.Effect<void, CheckFailed>;
  readonly scan: Effect.Effect<void, CheckFailed>;
  readonly budget: Effect.Effect<void, CheckFailed>;
  readonly rescan: Effect.Effect<void, CheckFailed>; // starts the breakdown's unit now
}

export class StorageApplierService extends Context.Service<StorageApplierService, Applier>()(
  'agentlab/storage/StorageApplierService',
) {
  static readonly make = Effect.gen(function* make() {
    const host = yield* HostContext;
    const disks = yield* StorageDisksService;
    const stored = yield* StorageStoredService;

    const check = (state: StorageState) =>
      Effect.gen(function* checking() {
        const units: Record<string, Use | null> = {};
        const agents = agentsOf(host);
        const st = host.cluster().storage;
        const perPerson = st.mode === 'per-person';
        for (const a of agents) {
          const unit = a.storage_unit;
          if (unit && !(unit in units)) {
            const use = yield* disks.usage(unit);
            units[unit] = use
              ? { ...use, ...(yield* disks.kind(unit, perPerson ? basename(unit) : 'pool', host.paths.state)) }
              : null;
          }
        }
        const usage: Record<string, Use | null> = {};
        for (const a of agents)
          usage[a.id] = a.storage_unit ? (units[a.storage_unit] ?? null) : yield* disks.hostUsage(a.path);
        const people: Record<string, Use | null> = {};
        if (perPerson) for (const a of agents) if (a.owner) people[emailKey(a.owner)] = usage[a.id] ?? null;
        const pool =
          perPerson || !Object.keys(units).length
            ? yield* disks.hostUsage(host.paths.data)
            : (Object.values(units)[0] ?? null);
        const converting = yield* disks.converts(host, agents);
        // read last, right before it is written: the scan and budget units write their parts of it meanwhile
        const previous = usageOf(host.store);
        const snapshot = {
          ...previous,
          at: now(),
          disks: usage,
          people,
          units,
          pool,
          converts: converting,
          images: yield* disks.images(host.paths.disks, agents, perPerson, st.pool_image),
        };
        saveUsage(host.store, snapshot);
        const unmounted = Object.entries(units)
          .filter(([, use]) => use === null)
          .map(([u]) => u)
          .sort();
        if (unmounted.length && JSON.stringify(state.unmounted) !== JSON.stringify(unmounted)) {
          host.events.record('alert', `Storage not mounted: ${unmounted.join(', ')}`, 'sudo agentctl apply', false);
        }
        state.unmounted = unmounted;
        for (const [unit, use] of Object.entries(units))
          if (use) yield* Effect.promise(() => alert(host, state, unit, `${basename(unit)} disk`, use));
        const wsl = lastBudget(host.store)?.wsl;
        if (wsl)
          yield* Effect.promise(() => wslCleanup(host, state, wsl)); // its alerts are the budget's (alerts.ts)
        else {
          const server = yield* disks.hostUsage(host.paths.data);
          yield* Effect.promise(() => alert(host, state, '_server', 'Server disk', server));
        }
        const scan = snapshot.scan;
        const scanned = scan?.stored ? scan.at : 0; // an older scan measured file sizes
        // a run that failed waits its turn too: started again at once, one that can't finish would never stop
        const tried = Math.max(scanned, state.scanTried ?? 0);
        const server = { load: loadavg()[0] ?? 0, cores: availableParallelism() };
        if (scanDue({ age: now() - tried, cleaned: cleanedSince(host, tried) }, server)) {
          state.scanTried = now();
          yield* Effect.promise(() => startScan(host));
        }
        const measured = snapshot.budget?.at ?? 0;
        if (now() - measured > BUDGET_EVERY_MS || cleanedSince(host, measured))
          yield* Effect.promise(() => startBudget(host));
      });

    // The per-folder breakdown (its own unit, at idle priority: it walks every agent's files).
    const scan = Effect.gen(function* scanning() {
      const started = now();
      const items: Row[] = [];
      const seen = new Map<string, Set<bigint>>(); // storage unit -> extents counted: a shared one counts once
      const mounts = yield* disks.mountPoints();
      for (const a of agentsOf(host)) {
        if (!existsSync(a.path)) continue;
        if (yield* stored.isBtrfs(a.path)) {
          let counted = seen.get(a.storage_unit);
          if (!counted) seen.set(a.storage_unit, (counted = new Set()));
          const sizes = yield* stored.walk(a.path, SCAN_DEPTH, counted, mounts);
          for (const [path, bytes] of Object.entries(sizes)) {
            if (bytes >= SCAN_MIN_BYTES || path === '') items.push({ agent: a.id, path, bytes });
          }
        } else {
          const { out } = yield* Effect.promise(() =>
            host.run(['du', '-x', '-B1', `--max-depth=${SCAN_DEPTH}`, a.path], { timeoutMs: 1_800_000 }),
          );
          items.push(...breakdown(out, a.id, a.path));
        }
      }
      const took = now() - started;
      // what each disk had in use as the scan ended, so the hub can tell growth since from the disk's own overhead
      const units: Record<string, number> = {};
      for (const u of new Set(agentsOf(host).map((a) => a.storage_unit))) {
        const use = u ? yield* disks.usage(u) : null;
        if (use) units[u] = use.used;
      }
      saveUsage(host.store, { ...usageOf(host.store), scan: { at: now(), took, items, units, stored: true } });
      host.events.record('scan', 'Storage breakdown updated', `took ${Math.round(took / SECOND_MS)} s`);
    });

    return {
      check: (state: StorageState) =>
        check(state).pipe(
          Effect.catchDefect((defect) => Effect.fail(failing('storage')(defect))),
          wide('host.storage.check'),
        ),
      scan: scan.pipe(
        Effect.catchDefect((defect) => Effect.fail(failing('scan')(defect))),
        wide('host.storage.scan'),
      ),
      budget: Effect.sync(() => {
        measureBudget(host);
      }).pipe(
        Effect.catchDefect((defect) => Effect.fail(failing('budget')(defect))),
        wide('host.storage.budget'),
      ),
      rescan: Effect.promise(() => startScan(host)).pipe(
        Effect.catchDefect((defect) => Effect.fail(failing('scan')(defect))),
        wide('host.storage.rescan'),
      ),
    };
  });

  static readonly layer: Layer.Layer<StorageApplierService, never, HostContext> = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(StorageDisksService.layer, StorageStoredService.layer)),
  );
}
