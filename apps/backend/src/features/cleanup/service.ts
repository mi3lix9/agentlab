// The cleanup, the host queue's `janitor` job (and `janitor-preview`, the same with `dry`, which only lists): every agent
// tidied, agentlab's leftovers on the host, every disk trimmed, the run kept in cleanup.json for the hub (the rules are
// utils/janitor.ts; each part is a service of its own).
import type { CleanupItem, CleanupLog } from '@agentlab/core/host';
import type { ClusterJson } from '@agentlab/platform/cluster';
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import { failing, type CheckFailed } from '@/core/errors.ts';
import { HostContext, type Host } from '@/core/host-context.ts';
import { CleanupHostagentService, type CleanupHostagent } from './hostagent.service.ts';
import { CleanupLeftoversService, type CleanupLeftovers } from './leftovers.service.ts';
import { CleanupLogService, type CleanupLogApi } from './log.service.ts';
import { CleanupScratchService, type CleanupScratch } from './scratch.service.ts';
import { CleanupTidyService, type CleanupTidy } from './tidy.service.ts';
import { AGENTS_AT_ONCE, gb, reportLine, type Step, type Tidied } from './utils/janitor.ts';

export interface CleanupDone {
  report: string[];
  freed: number;
  items: CleanupItem[];
}

interface Cleanup {
  readonly run: (dry: boolean, why?: string, step?: Step) => Effect.Effect<CleanupDone, CheckFailed>;
  readonly log: Effect.Effect<CleanupLog>;
}

export class CleanupService extends Context.Service<CleanupService, Cleanup>()('agentlab/cleanup/CleanupService') {
  static make(
    host: Host,
    tidy: CleanupTidy,
    hostagent: CleanupHostagent,
    leftovers: CleanupLeftovers,
    log: CleanupLogApi,
    scratch: CleanupScratch,
  ): Cleanup {
    // The whole cleanup: every agent tidied, agentlab's leftovers on the host, every disk trimmed, the run recorded, and
    // one closing event on the hub's feed (which the storage breakdown watches to know it is out of date).
    const janitor = (dry: boolean, why: string, step: Step): Effect.Effect<CleanupDone, CheckFailed> =>
      Effect.gen(function* janitoring() {
        const at = Date.now();
        const cfg = host.cluster();
        const report: string[] = [];
        const items: CleanupItem[] = [];
        let freed = 0;
        // a real run tidies the agents sharing a disk one after another, so each one's space freed is its own
        const lanes = new Map<string, ClusterJson['agents']>();
        for (const a of cfg.agents) {
          const lane = dry ? a.id : a.storage_unit || a.path;
          lanes.set(lane, [...(lanes.get(lane) ?? []), a]);
        }
        const done = new Map<string, Tidied>();
        yield* Effect.forEach(
          [...lanes.values()],
          (agents) =>
            Effect.forEach(
              agents,
              (a) =>
                Effect.map(tidy.tidy(a, dry, step), (got) => {
                  done.set(a.id, got);
                }),
              { discard: true },
            ),
          { concurrency: AGENTS_AT_ONCE, discard: true },
        );
        for (const a of cfg.agents) {
          const got = done.get(a.id);
          if (!got) continue;
          report.push(...got.lines);
          items.push(...got.items);
          freed += got.freed;
        }
        step("Checking the host agent's worktrees and caches…");
        const own = yield* hostagent.tidy(dry);
        const cleaned = own.filter((i) => i.outcome === 'cleaned');
        const bytes = cleaned.reduce((n, i) => n + i.bytes, 0);
        const trees = cleaned.filter((i) => i.kind === 'worktree').length;
        if (cleaned.length) {
          const verb = dry ? 'would remove' : 'removed';
          report.push(
            `host agent: ${verb} ${trees} worktrees, trimmed ${cleaned.length - trees} caches (${gb(bytes)} GB)`,
          );
        }
        items.push(...own);
        if (!dry) freed += bytes;
        step("Clearing the host agent's session scratch…");
        const scratched = yield* scratch.host(dry);
        const scratchLine = reportLine('host agent', scratched, dry);
        if (scratchLine) report.push(scratchLine);
        items.push(...scratched);
        step("Looking for agentlab's leftovers on the host…");
        const found = yield* leftovers.all(dry);
        items.push(...found);
        for (const [kind, who] of [
          ['temp', 'host: temporary folders'],
          ['docker', 'host: Docker'],
        ] as const) {
          const line = reportLine(
            who,
            found.filter((i) => i.kind === kind),
            dry,
          );
          if (line) report.push(line);
        }
        if (!dry) {
          const kept = [...scratched, ...found].filter((i) => i.outcome === 'cleaned');
          freed += kept.reduce((n, i) => n + i.bytes, 0);
        }
        if (!dry) step('Trimming the disk images…');
        for (const line of yield* tidy.trim(cfg, dry)) {
          report.push(line);
          items.push({ kind: 'files', agent: '', name: 'disk image', outcome: 'cleaned', why: line, bytes: 0 });
        }
        const leftover = new Set(['container', 'network', 'volume', 'process', 'temp']);
        const removed = items.filter((i) => i.outcome === 'cleaned' && leftover.has(i.kind)).length;
        if (removed) report.push(`${dry ? 'would stop or remove' : 'stopped or removed'} ${removed} leftovers`);
        if (dry) freed = items.reduce((n, i) => n + (i.outcome === 'cleaned' ? i.bytes : 0), 0);
        const compacting = dry ? '' : yield* tidy.compact(freed);
        if (compacting) report.push(compacting);
        yield* log.record({ at, took: Date.now() - at, dry, why, freed, items });
        if (!dry) {
          const title = freed >= 5e7 ? `Cleanup freed ${gb(freed)} GB` : 'Cleanup: nothing to free';
          host.events.record('cleanup', title, report.join(' · ').slice(0, 600));
        }
        return { report, freed, items };
      });

    return {
      run: (dry, why = 'by hand', step = () => undefined) =>
        janitor(dry, why, step).pipe(
          Effect.catchDefect((error) => Effect.fail(failing('cleanup')(error))),
          wide('host.cleanup.run', { cleanup: { dry, why } }),
        ),
      log: log.read,
    };
  }

  static readonly layer: Layer.Layer<
    CleanupService,
    never,
    | HostContext
    | CleanupTidyService
    | CleanupHostagentService
    | CleanupLeftoversService
    | CleanupLogService
    | CleanupScratchService
  > = Layer.effect(
    CleanupService,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      return CleanupService.of(
        CleanupService.make(
          host,
          yield* CleanupTidyService,
          yield* CleanupHostagentService,
          yield* CleanupLeftoversService,
          yield* CleanupLogService,
          yield* CleanupScratchService,
        ),
      );
    }),
  );
}
