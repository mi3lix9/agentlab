// The cleanup of one agent: its processes, Docker, worktrees, scratch builds, caches, transcripts and package files (the
// rules and constants are utils/janitor.ts), and the disks' trim and the WSL compaction request after a run.
import { existsSync, statfsSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { ClusterJson } from '@agentlab/platform/cluster';
import type { CleanupItem } from '@agentlab/core/host';
import { COMPACT_AFTER, onWsl, writeCompactRequest } from '@agentlab/platform/storage/wsl';
import { Context, Effect, Layer } from 'effect';
import { HostContext, type Host } from '@/core/host-context.ts';
import { StacksInventoryService } from '@/features/stacks/index.ts';
import { scannedRows, StorageDisksService } from '@/features/storage/index.ts';
import { CleanupCachesService, type CleanupCaches } from './caches.service.ts';
import { CleanupDedupeService, type CleanupDedupe } from './dedupe.service.ts';
import { CleanupLogService, type CleanupLogApi } from './log.service.ts';
import { CleanupProcsService, type CleanupProcs } from './procs.service.ts';
import { CleanupScanService, type CleanupScan } from './scan.service.ts';
import { CleanupScratchService, type CleanupScratch } from './scratch.service.ts';
import {
  CACHES_AT,
  CLEAR_CACHES,
  CLEAR_MORE,
  DOCKER_PRUNE,
  gb,
  LONG,
  NOTICE_DAYS,
  ORPHAN_DAYS,
  reportLine,
  SCRATCH_DAYS,
  SCRATCH_FULL_DAYS,
  SETTLED_HOURS,
  TRANSCRIPT_DAYS,
  TRANSCRIPT_FULL_DAYS,
  TURBO_DAYS,
  worktreeItems,
  type Step,
  type Tidied,
} from './utils/janitor.ts';

export interface CleanupTidy {
  readonly tidy: (agent: ClusterJson['agents'][number], dry: boolean, step?: Step) => Effect.Effect<Tidied>;
  // Hands the blocks freed inside each disk image back to the host disk (the images are sparse files).
  readonly trim: (
    cfg: Pick<ClusterJson, 'agents'>,
    dry: boolean,
    mounted?: (unit: string) => Effect.Effect<boolean>,
  ) => Effect.Effect<string[]>;
  // On WSL, after a run that freed COMPACT_AFTER or more: trim the system disk, then ask the Windows boot task to compact
  // it at [wsl] compact_time, so Windows gets the space back (never a fixed disk). A report line, '' when it did not ask.
  readonly compact: (freed: number) => Effect.Effect<string>;
}

export class CleanupTidyService extends Context.Service<CleanupTidyService, CleanupTidy>()(
  'agentlab/cleanup/CleanupTidyService',
) {
  static make(
    host: Host,
    procs: CleanupProcs,
    scan: CleanupScan,
    caches: CleanupCaches,
    dedupe: CleanupDedupe,
    log: CleanupLogApi,
    inventory: StacksInventoryService['Service'],
    disks: StorageDisksService['Service'],
    scratch: CleanupScratch,
  ): CleanupTidy {
    const used = (path: string): [number, number] => {
      const s = statfsSync(path);
      return [(s.blocks - s.bfree) * s.bsize, s.blocks * s.bsize];
    };

    // The storage page's last breakdown of the agent's folders (only those of SCAN_MIN_BYTES or more), by full path.
    const scannedSizes = (agent: string, root: string): ((path: string) => number | undefined) => {
      const sizes = new Map<string, number>();
      for (const [who, path, bytes] of scannedRows(host.store)) if (who === agent) sizes.set(join(root, path), bytes);
      return (path) => sizes.get(path);
    };

    // What the last real run said of the agent's identical package files: a dry run doesn't read them all.
    const lastShared = (agent: string): Effect.Effect<string> =>
      Effect.gen(function* reading() {
        const last = (yield* log.read).runs[0];
        if (!last) return 'no run has yet';
        const got = last.items.find((i) => i.agent === agent && i.name.endsWith(' identical package files'));
        return got ? `the last run shared ${got.name.split(' ')[0]} (${gb(got.bytes)} GB)` : 'the last run found none';
      });

    const tidy: CleanupTidy['tidy'] = (agent, dry, step = () => undefined) =>
      Effect.gen(function* tidying() {
        const root = agent.path;
        const unit = agent.storage_unit || root;
        const id = agent.id;
        step(`Checking ${id}…`);
        const cid = yield* Effect.orDie(inventory.agentContainer(host, id));
        const files = (name: string, outcome: CleanupItem['outcome'], why: string, bytes = 0): CleanupItem => ({
          kind: 'files',
          agent: id,
          name,
          outcome,
          why,
          bytes,
        });
        if (!cid) return { lines: [], freed: 0, items: [files('the agent', 'skipped', 'not running')] };
        const chats = yield* Effect.cached(scan.chatsDone(id, cid)); // T3 asked once for both
        step(`Checking ${id}'s processes…`);
        const items = yield* procs.sweep(id, cid, dry, { chats });
        if (!existsSync(root) || (agent.storage_unit && !(yield* disks.isMount(unit)))) {
          return { lines: [], freed: 0, items: [...items, files('its folder', 'skipped', 'its disk is not mounted')] };
        }
        const lines: string[] = [];
        const [before, total] = used(unit);
        const full = total > 0 && (100 * before) / total >= CACHES_AT; // filling up: unused images of any age, more caches
        if (!dry) {
          step(`Pruning ${id}'s Docker…`);
          const age = full ? ['-e', 'IMAGES_AGE=1h'] : [];
          const pruned = (yield* Effect.promise(() =>
            host.run(['docker', 'exec', ...age, '-u', 'agent', cid, 'sh', '-c', DOCKER_PRUNE], LONG),
          )).out;
          for (const l of pruned.split('\n').filter((x) => x.trim())) {
            lines.push(`${id}: ${l}`);
            items.push({ kind: 'docker', agent: id, name: "the agent's Docker", outcome: 'cleaned', why: l, bytes: 0 });
          }
        }
        step(`Checking ${id}'s worktrees…`);
        const idle = yield* scan.idleWorktrees(id, cid, root, Date.now(), full ? 0 : SETTLED_HOURS, ORPHAN_DAYS, chats);
        const trees = `${idle.join('\n')}\n`;
        const env = ['-e', `DRY=${dry ? '1' : ''}`, '-e', `NOTICE_DAYS=${NOTICE_DAYS}`];
        const removed = (yield* Effect.promise(() =>
          host.run(['docker', 'exec', '-i', ...env, '-u', 'agent', cid, 'agent-worktree-remove'], {
            ...LONG,
            stdin: trees,
          }),
        )).out;
        const last = removed ? (removed.split('\n').at(-1) ?? '') : 'no worktrees';
        lines.push(`${id}: ${last}`);
        items.push(...worktreeItems(id, last));
        if (!removed)
          items.push({
            kind: 'worktree',
            agent: id,
            name: 'worktrees',
            outcome: 'skipped',
            why: "the agent couldn't say",
            bytes: 0,
          });
        const verb = dry ? 'would remove' : 'removed';
        const known = dry ? scannedSizes(id, root) : undefined;
        let days = full ? SCRATCH_FULL_DAYS : SCRATCH_DAYS;
        step(`Looking for old builds and caches in ${id}…`);
        const [gone, freedBuilds] = yield* scan
          .staleBuilds(root, Date.now(), days)
          .pipe(Effect.flatMap((found) => scan.clear(root, found, dry, known)));
        if (gone.length) {
          const folders = [...new Set(gone.map((g) => relative(`${root}/home`, g).split('/')[0] ?? ''))].sort();
          lines.push(
            `${id}: ${verb} ${gone.length} node_modules/Python environment folders (${gb(freedBuilds)} GB) in scratch ` +
              `folders untouched ${days} days: ${folders.join(', ')}`,
          );
          const name = `${gone.length} node_modules and Python environments`;
          items.push(files(name, 'cleaned', `in scratch folders untouched ${days} days`, freedBuilds));
        }
        const [turbo, freedTurbo] = yield* scan
          .turboEntries(root, Date.now(), full ? 0 : TURBO_DAYS)
          .pipe(Effect.flatMap((found) => scan.clear(root, found, dry, known)));
        if (turbo.length) {
          const kept = full ? 'all of them while storage fills' : `${TURBO_DAYS} days old or more`;
          lines.push(`${id}: ${verb} ${turbo.length} Turborepo cache entries (${gb(freedTurbo)} GB, ${kept})`);
          items.push(files(`${turbo.length} Turborepo cache entries`, 'cleaned', kept, freedTurbo));
        }
        days = full ? TRANSCRIPT_FULL_DAYS : TRANSCRIPT_DAYS;
        const [talk, freedTalk] = yield* scan
          .oldTranscripts(root, Date.now(), days)
          .pipe(Effect.flatMap((found) => scan.clear(root, found, dry, known)));
        if (talk.length) {
          lines.push(
            `${id}: ${verb} ${talk.length} Claude/Codex session files untouched ${days} days (${gb(freedTalk)} GB)`,
          );
          items.push(
            files(`${talk.length} Claude and Codex session files`, 'cleaned', `untouched ${days} days`, freedTalk),
          );
        }
        for (const c of yield* caches.trim(root, 'home', id, dry, full)) {
          lines.push(`${id}: ${verb} ${c.name} (${gb(c.bytes)} GB)`);
          items.push(c);
        }
        step(`Clearing ${id}'s session scratch…`);
        const scratched = yield* scratch.agent(id, cid, dry);
        const scratchLine = reportLine(id, scratched, dry);
        if (scratchLine) lines.push(scratchLine);
        items.push(...scratched);
        if (dry) {
          // reading every package file takes minutes: only a real run does it
          items.push(files('identical package files', 'skipped', `shared by the real run; ${yield* lastShared(id)}`));
        } else {
          step(`Sharing identical package files in ${id}…`);
          const [n, saved] = yield* dedupe.dedupe([`${root}/workspace`, `${root}/home`]);
          if (n) {
            lines.push(`${id}: shared ${n} identical package files (${gb(saved)} GB)`);
            items.push(files(`${n} identical package files`, 'cleaned', 'now one copy on disk', saved));
          }
          step(`Clearing ${id}'s package caches…`);
          yield* Effect.promise(() =>
            host.run(
              ['docker', 'exec', '-u', 'agent', cid, 'bash', '-lc', CLEAR_CACHES + (full ? `\n${CLEAR_MORE}` : '')],
              LONG,
            ),
          );
          const more = full ? `, downloaded browsers and models too (its storage at ${CACHES_AT} % or more)` : '';
          lines.push(`${id}: package caches cleared${more}`);
          items.push(files('package caches', 'cleaned', `npm, pnpm, pip, uv and build caches${more}`));
        }
        return { lines, freed: Math.max(0, before - used(unit)[0]), items };
      });

    return {
      tidy,
      trim: (cfg, dry, mounted = (unit) => disks.isMount(unit)) =>
        Effect.gen(function* trimming() {
          const units = [...new Set(cfg.agents.map((a) => a.storage_unit).filter(Boolean))].sort();
          const out: string[] = [];
          for (const unit of units) {
            if ((yield* mounted(unit)) && !dry) {
              const line = (yield* Effect.promise(() => host.run(['fstrim', '-v', unit], LONG))).out.trim();
              if (line) out.push(line);
            }
          }
          return out;
        }),
      compact: (freed) =>
        Effect.gen(function* compacting() {
          const cfg = host.cluster();
          if (freed < COMPACT_AFTER || !cfg.wsl_autostart || cfg.wsl_disk_type === 'fixed' || !onWsl()) return '';
          yield* Effect.promise(() => host.run(['fstrim', '/'], LONG));
          return writeCompactRequest(freed, 'the cleanup') ? 'asked for a WSL disk compaction' : '';
        }),
    };
  }

  static readonly layer: Layer.Layer<
    CleanupTidyService,
    never,
    | HostContext
    | CleanupProcsService
    | CleanupScanService
    | CleanupCachesService
    | CleanupDedupeService
    | CleanupLogService
    | StacksInventoryService
    | StorageDisksService
    | CleanupScratchService
  > = Layer.effect(
    CleanupTidyService,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      return CleanupTidyService.of(
        CleanupTidyService.make(
          host,
          yield* CleanupProcsService,
          yield* CleanupScanService,
          yield* CleanupCachesService,
          yield* CleanupDedupeService,
          yield* CleanupLogService,
          yield* StacksInventoryService,
          yield* StorageDisksService,
          yield* CleanupScratchService,
        ),
      );
    }),
  );
}
