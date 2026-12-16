// What the cleanup finds in an agent's folders and removes: idle worktrees (by the agent's T3), rebuildable folders in
// scratch projects, old Turborepo cache entries, old agent transcripts. The agent's folders are walked through open folder
// handles: a link it planted (a symlinked .claude, a .turbo/cache pointing at /etc) is never followed, and `clear` reopens
// each path the same way before removing it.
import { existsSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { MAX_DEPTH, type SafeFolder } from '@agentlab/platform/files/safe';
import { runtime } from '@agentlab/core/runtime';
import { Context, Effect, Layer } from 'effect';
import { askAccounts } from '@/core/accounts-client.ts';
import { HostContext, type Host } from '@/core/host-context.ts';
import { DAY_MS, HOUR_MS } from '@agentlab/platform/utils/time';
import { inMs, T3_TREES } from './utils/hostagent.ts';
import { ORPHAN_DAYS, SCRATCH_DAYS, SETTLED_HOURS, TRANSCRIPT_DAYS, TRANSCRIPTS, TURBO_DAYS } from './utils/janitor.ts';
import { CleanupWalkService, type Walk } from './walk.service.ts';

type Done = Map<string, number | null> | undefined;

export interface CleanupScan {
  // Per worktree path when its last chat finished (null while one is live), from the agent's Accounts app; undefined when
  // it couldn't answer or its T3 has no database yet.
  readonly chatsDone: (agentId: string, cid: string) => Effect.Effect<Done>;
  // Worktrees (agent-side paths) whose chats have all been done long enough, per the agent's T3; none while the agent can't
  // say. `ask` stands in for the agent's answer (the cleanup asks T3 once for both).
  readonly idleWorktrees: (
    agentId: string,
    cid: string,
    root: string,
    now?: number,
    hours?: number,
    days?: number,
    ask?: Effect.Effect<Done>,
  ) => Effect.Effect<string[]>;
  // Rebuildable folders (node_modules, Python environments) in the agent's home scratch projects nobody touched for `days`.
  readonly staleBuilds: (root: string, now?: number, days?: number, depth?: number) => Effect.Effect<string[]>;
  // Turborepo cache entries (.turbo/cache) written `days` ago or more, in the agent's repos, worktrees and copies
  // (workspace and home): Turborepo never prunes its own cache.
  readonly turboEntries: (root: string, now?: number, days?: number, depth?: number) => Effect.Effect<string[]>;
  // Claude's and Codex's session files not written for `days`.
  readonly oldTranscripts: (root: string, now?: number, days?: number) => Effect.Effect<string[]>;
  // [paths, bytes freed] removing each (a folder with what is in it); every path is under the agent's folder `root`, and is
  // reopened from there part by part, never through a link. `dry` only counts, and never walks a folder: its size is the
  // storage page's last measure of it (`known`), or 0 when that didn't list it.
  readonly clear: (
    root: string,
    paths: readonly string[],
    dry: boolean,
    known?: (path: string) => number | undefined,
  ) => Effect.Effect<[string[], number]>;
  readonly clearBuilds: (root: string, days?: number, dry?: boolean) => Effect.Effect<[string[], number]>;
}

export class CleanupScanService extends Context.Service<CleanupScanService, CleanupScan>()(
  'agentlab/cleanup/CleanupScanService',
) {
  static make(host: Host, walk: Walk = CleanupWalkService.make()): CleanupScan {
    // `fn` on each folder below `folder` (itself at `path`) down to `depth`, not into those `skip` names; a link is skipped.
    const walkFolders = (
      folder: SafeFolder,
      path: string,
      depth: number,
      fn: (f: SafeFolder, path: string) => void,
      skip: readonly string[] = [],
    ): void => {
      fn(folder, path);
      if (depth <= 0) return;
      for (const e of folder.entries()) {
        if (!e.dir || skip.includes(e.name)) continue;
        using sub = walk.open(folder, e.name); // gone, or a link by now: skipped
        if (sub) walkFolders(sub, join(path, e.name), depth - 1, fn, skip);
      }
    };

    // Names in `folder` (files or folders) last changed `days` ago or more.
    const olderIn = (folder: SafeFolder, now: number, days: number): string[] =>
      folder
        .entries()
        .map((e) => e.name)
        .filter((name) => {
          const st = folder.lstat(name);
          return st !== undefined && now - st.mtimeMs >= days * DAY_MS;
        });

    const chatsDone = (agentId: string, cid: string): Effect.Effect<Done> =>
      Effect.promise(async () => {
        try {
          const { known, trees } = await askAccounts(host, agentId, cid, runtime.worktrees, {});
          return known ? new Map(Object.entries(trees).map(([wt, use]) => [wt, inMs(use).done])) : undefined;
        } catch {
          return undefined;
        }
      });

    const idleWorktrees: CleanupScan['idleWorktrees'] = (
      agentId,
      cid,
      root,
      now = Date.now(),
      hours = SETTLED_HOURS,
      days = ORPHAN_DAYS,
      ask = chatsDone(agentId, cid),
    ) =>
      Effect.gen(function* looking() {
        const doneSince = yield* ask;
        if (!doneSince) return [];
        // [on the host, in the agent]: the agent's T3 makes its worktrees in the workspace, a T3 on its defaults in its home
        const places = [
          [`${root}/workspace/worktrees`, '/workspace/worktrees'],
          [`${root}/home/${T3_TREES}`, `/home/agent/${T3_TREES}`],
        ] as const;
        // [path, agent-side path, thread folder]: T3 makes <repo>/<name>, or <project>/<thread>/<repo> for a project of
        // several repos (the thread folder then holds one worktree per repo); a chat's own `git worktree add` may make <name>
        const found: [string, string, string?][] = [];
        const isTree = (path: string): boolean => existsSync(`${path}/.git`) && statSync(`${path}/.git`).isFile();
        for (const [base, inside] of places) {
          for (const repo of walk.entries(base)) {
            if (isTree(repo.path)) {
              found.push([repo.path, `${inside}/${repo.name}`]);
            } else if (repo.dir) {
              for (const n of walk.entries(repo.path)) {
                const at = `${inside}/${repo.name}/${n.name}`;
                if (isTree(n.path)) found.push([n.path, at]);
                else if (n.dir)
                  for (const r of walk.entries(n.path)) if (isTree(r.path)) found.push([r.path, `${at}/${r.name}`, at]);
              }
            }
          }
        }
        const out: string[] = [];
        for (const [path, wt, thread] of found) {
          // A chat records the one repo it works in; the thread's other repos have no chat of their own and follow it.
          const uses = doneSince.has(wt)
            ? [doneSince.get(wt)]
            : thread
              ? [...doneSince].filter(([w]) => w.startsWith(`${thread}/`)).map(([, since]) => since)
              : [];
          if (!uses.length) {
            if (now - statSync(path).mtimeMs > days * DAY_MS) out.push(wt); // orphan: no chat knows it
          } else if (uses.every((since) => typeof since === 'number' && now - since > hours * HOUR_MS)) out.push(wt);
        }
        return out;
      });

    const staleBuilds: CleanupScan['staleBuilds'] = (root, now = Date.now(), days = SCRATCH_DAYS, depth = 4) =>
      Effect.sync(() => {
        using home = walk.open(root, 'home');
        if (!home) return [];
        const out: string[] = [];
        for (const project of home.entries()) {
          if (project.name.startsWith('.') || !project.dir) continue;
          using folder = walk.open(home, project.name);
          if (!folder) continue;
          const found: string[] = [];
          const visit = (dir: SafeFolder, path: string, level: number): void => {
            if (level >= depth) return;
            for (const e of dir.entries()) {
              if (!e.dir) continue;
              if (walk.rebuildableIn(dir, e.name)) found.push(join(path, e.name));
              else if (e.name !== '.git') {
                try {
                  using sub = dir.folder(e.name);
                  visit(sub, join(path, e.name), level + 1);
                } catch {
                  continue;
                }
              }
            }
          };
          visit(folder, join(root, 'home', project.name), 0);
          if (found.length && now - walk.newestIn(folder) > days * DAY_MS) out.push(...found);
        }
        return out;
      });

    const turboEntries: CleanupScan['turboEntries'] = (root, now = Date.now(), days = TURBO_DAYS, depth = 6) =>
      Effect.sync(() => {
        const out: string[] = [];
        for (const top of ['workspace', 'home']) {
          using folder = walk.open(root, top);
          if (!folder) continue;
          walkFolders(
            folder,
            join(root, top),
            depth - 1,
            (dir, path) => {
              using cache = walk.open(dir, '.turbo/cache');
              if (cache) out.push(...olderIn(cache, now, days).map((name) => join(path, '.turbo/cache', name)));
            },
            ['node_modules', '.git', '.turbo'],
          );
        }
        return out;
      });

    const oldTranscripts: CleanupScan['oldTranscripts'] = (root, now = Date.now(), days = TRANSCRIPT_DAYS) =>
      Effect.sync(() => {
        const out: string[] = [];
        for (const sub of TRANSCRIPTS) {
          using folder = walk.open(root, sub);
          if (!folder) continue;
          walkFolders(folder, join(root, sub), MAX_DEPTH, (dir, path) => {
            const files = dir.entries().filter((e) => !e.dir);
            const old = new Set(olderIn(dir, now, days));
            out.push(...files.filter((e) => old.has(e.name)).map((e) => join(path, e.name)));
          });
        }
        return out;
      });

    const clear: CleanupScan['clear'] = (root, paths, dry, known = () => undefined) =>
      Effect.sync((): [string[], number] => {
        let freed = 0;
        for (const p of paths) {
          const rel = relative(root, p);
          if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
          const up = dirname(rel);
          using parent = walk.open(root, up === '.' ? '' : up);
          const name = basename(rel);
          const st = parent?.lstat(name);
          if (!parent || !st) continue;
          if (!st.isDirectory()) {
            if (st.nlink === 1) freed += st.blocks * 512;
            if (!dry) parent.remove(name);
            continue;
          }
          if (dry) {
            freed += known(p) ?? 0;
            continue;
          }
          freed += walk.removeTree(parent, name);
        }
        return [[...paths], freed];
      });

    return {
      chatsDone,
      idleWorktrees,
      staleBuilds,
      turboEntries,
      oldTranscripts,
      clear,
      clearBuilds: (root, days = SCRATCH_DAYS, dry = false) =>
        Effect.flatMap(staleBuilds(root, Date.now(), days), (found) => clear(root, found, dry)),
    };
  }

  static readonly layer: Layer.Layer<CleanupScanService, never, HostContext | CleanupWalkService> = Layer.effect(
    CleanupScanService,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      const walk = yield* CleanupWalkService;
      return CleanupScanService.of(CleanupScanService.make(host, walk));
    }),
  );
}
