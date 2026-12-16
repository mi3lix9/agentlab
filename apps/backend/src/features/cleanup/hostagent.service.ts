// The cleanup of the host agent's worktrees and caches, when it is on (utils/hostagent.ts has the rules).
import { statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CleanupItem } from '@agentlab/core/host';
import { runtime, type WorktreeUse } from '@agentlab/core/runtime';
import { overCap } from '@agentlab/core/storage';
import { Context, Effect, Layer } from 'effect';
import { askAccounts } from '@/core/accounts-client.ts';
import { HostContext, type Host } from '@/core/host-context.ts';
import { measuredBudget } from '@/features/storage/index.ts';
import { DAY_MS } from '@agentlab/platform/utils/time';
import { ageText } from '@agentlab/core/text-rules';
import {
  DONE_PR_DAYS,
  IDLE_DAYS,
  inMs,
  LEFTOVER_DAYS,
  prLook,
  SAVED_REFS,
  T3_TREES,
  type Git,
  type PrLook,
  type Prs,
} from './utils/hostagent.ts';
import { CleanupCachesService, type CleanupCaches } from './caches.service.ts';
import { CleanupWalkService, type Walk } from './walk.service.ts';

export interface CleanupHostagent {
  // The home's idle, safe T3 worktrees removed (`dry`: listed), each one an item; the rest listed as skipped with why.
  // `uses`: its chats' use of each, from its T3; undefined when it can't say. `prs`: what GitHub says of each branch's PR
  // (an open PR keeps its worktree; a merged or closed one lets a quiet, finished worktree go sooner); none: no PR known.
  readonly pruneTrees: (
    git: Git,
    home: string,
    agent: string,
    uses: Map<string, WorktreeUse> | undefined,
    dry: boolean,
    now?: number,
    days?: number,
    prs?: Prs,
  ) => Effect.Effect<CleanupItem[]>;
  // The host agent's worktrees and caches, when it is on.
  readonly tidy: (dry: boolean, now?: number) => Effect.Effect<CleanupItem[]>;
}

// What decides a worktree: it stays (with why), or it goes (with why), after its unsaved changes are kept as a ref.
type Verdict = { keep: string } | { go: string; save: boolean };

export class CleanupHostagentService extends Context.Service<CleanupHostagentService, CleanupHostagent>()(
  'agentlab/cleanup/CleanupHostagentService',
) {
  static make(host: Host, caches: CleanupCaches, walk: Walk = CleanupWalkService.make()): CleanupHostagent {
    // Every worktree T3 made in the home.
    const t3Trees = (home: string): string[] => {
      const out: string[] = [];
      for (const project of walk.entries(join(home, T3_TREES))) {
        if (!project.dir) continue;
        for (const wt of walk.entries(project.path)) {
          if (wt.dir && statSync(join(wt.path, '.git'), { throwIfNoEntry: false })?.isFile()) out.push(wt.path);
        }
      }
      return out;
    };

    // When anything unsaved in the worktree was last touched: its changed files, or else its last commit (epoch ms).
    const touchedAt = (git: Git, wt: string, status: string[]): Effect.Effect<number> =>
      Effect.gen(function* touching() {
        const log = yield* Effect.promise(() => git(['-C', wt, 'log', '-1', '--format=%ct', 'HEAD']));
        let last = /^\d+$/.test(log.out.trim()) ? Number(log.out.trim()) * 1000 : 0;
        for (const line of status.slice(0, 5000)) {
          const path = line.slice(3).split(' -> ').at(-1) ?? '';
          last = Math.max(
            last,
            statSync(join(wt, path.replace(/^"|"$/g, '')), { throwIfNoEntry: false })?.mtimeMs ?? 0,
          );
        }
        return last;
      });

    const judge = (
      git: Git,
      wt: string,
      use: WorktreeUse | undefined,
      now: number,
      days: number,
      pr: PrLook,
    ): Effect.Effect<Verdict> =>
      Effect.gen(function* judging() {
        const ask = (args: string[]) => Effect.promise(() => git(args));
        const stay = (why: string): Verdict => ({ keep: why });
        if (use?.running) return stay('its chat is running');
        if (pr.state === 'open') return stay('its PR is open');
        const finished = pr.state === 'merged' || pr.state === 'closed';
        const quiet = finished ? DONE_PR_DAYS : days;
        if (use && use.open > 0 && now - use.last < quiet * DAY_MS) {
          return stay(`its chat ran ${ageText(now - use.last)} ago`);
        }
        if (!use) {
          // no chat knows it: idle once git last changed it (its index, HEAD or reflog) `quiet` days ago
          const dir = yield* ask(['-C', wt, 'rev-parse', '--absolute-git-dir']);
          if (dir.code !== 0 || dir.out.includes('\n')) return stay('git cannot read it');
          const gitDir = dir.out.trim();
          const changed = Math.max(
            ...['index', 'HEAD', 'logs/HEAD'].map(
              (f) => statSync(join(gitDir, f), { throwIfNoEntry: false })?.mtimeMs ?? 0,
            ),
          );
          if (now - changed < quiet * DAY_MS) {
            return stay(`no chat knows it, and git changed it ${ageText(now - changed)} ago`);
          }
        }
        const status = yield* ask(['--no-optional-locks', '-C', wt, 'status', '--porcelain']); // a look writes nothing
        if (status.code !== 0) return stay('git cannot read its changes');
        const changes = status.out.split('\n').filter(Boolean);
        // unsaved changes are left over only once GitHub itself says the PR merged (git alone finding HEAD in main is no PR)
        const leftover = pr.state === 'merged' && !pr.inMain;
        if (changes.length && !leftover) return stay(`${changes.length} uncommitted or untracked changes`);
        // a merged PR holds every commit up to its last one (squashed or not); only commits after it are unsaved
        let covered = pr.state === 'merged' && pr.inMain === true;
        if (pr.state === 'merged' && pr.head) {
          covered = (yield* ask(['-C', wt, 'merge-base', '--is-ancestor', 'HEAD', pr.head])).code === 0;
        }
        if (!covered) {
          const ahead = yield* ask(['-C', wt, 'rev-list', '--count', 'HEAD', '--not', '--remotes']);
          if (ahead.code !== 0 || !/^\d+$/.test(ahead.out.trim())) return stay('git cannot read its commits');
          const n = Number(ahead.out.trim());
          if (n) return stay(`${n} commits on no remote branch`);
        }
        const done = pr.state === 'none' || pr.state === 'unknown' ? '' : `its PR is ${pr.state}`;
        if (!changes.length) return { go: done, save: false };
        const touched = yield* touchedAt(git, wt, changes);
        if (now - touched < LEFTOVER_DAYS * DAY_MS) {
          return stay(
            `${changes.length} unsaved changes; its PR is merged, so it goes ${LEFTOVER_DAYS} days after the last one`,
          );
        }
        return { go: `${done}; ${changes.length} unsaved changes left over, kept as a ref`, save: true };
      });

    // `wt` removed with git, then its repository's worktree list pruned; '' or why not. `save`: its unsaved changes are
    // first kept as a ref in the repository (what git stash would hold), then the removal does not ask.
    const remove = (git: Git, wt: string, name: string, save: boolean): Effect.Effect<string> =>
      Effect.gen(function* removing() {
        const ask = (args: string[]) => Effect.promise(() => git(args));
        const common = yield* ask(['-C', wt, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
        if (common.code !== 0 || common.out.includes('\n')) return 'git cannot find its repository';
        const repo = dirname(common.out.trim());
        if (save) {
          yield* ask(['-C', wt, 'add', '-A', '--', '.', ':!node_modules']);
          const snap = (yield* ask(['-C', wt, 'stash', 'create'])).out.trim();
          const head = (yield* ask(['-C', wt, 'rev-parse', 'HEAD'])).out.trim();
          const ref = `${SAVED_REFS}/${name.replaceAll('/', '-')}`;
          const kept = yield* ask(['-C', repo, 'update-ref', ref, snap || head]);
          if (kept.code !== 0) return 'its unsaved changes could not be kept as a ref';
        }
        const gone = yield* ask(['-C', repo, 'worktree', 'remove', ...(save ? ['--force'] : []), wt]);
        if (gone.code !== 0) return `git refused: ${gone.out.trim().split('\n').at(-1) ?? ''}`.slice(0, 200);
        yield* ask(['-C', repo, 'worktree', 'prune']);
        return '';
      });

    const pruneTrees: CleanupHostagent['pruneTrees'] = (git, home, agent, uses, dry, at, idleDays, prs) =>
      Effect.gen(function* pruning() {
        const now = at ?? Date.now();
        const days = idleDays ?? IDLE_DAYS;
        const trees = t3Trees(home);
        if (!trees.length) return [];
        const name = (wt: string): string => wt.slice(join(home, T3_TREES).length + 1);
        const item = (wt: string, outcome: CleanupItem['outcome'], why: string, bytes = 0): CleanupItem => ({
          kind: 'worktree',
          agent,
          name: name(wt),
          outcome,
          why,
          bytes,
        });
        if (!uses) return trees.map((wt) => item(wt, 'skipped', "T3's database cannot be read"));
        const out: CleanupItem[] = [];
        for (const wt of trees) {
          const use = uses.get(wt);
          const branch = prs
            ? (yield* Effect.promise(() => git(['-C', wt, 'branch', '--show-current']))).out.trim()
            : '';
          const pr: PrLook = prs && branch ? yield* prs(wt, branch) : { state: 'none', head: '' };
          const verdict = yield* judge(git, wt, use, now, days, pr);
          if ('keep' in verdict) {
            out.push(item(wt, 'skipped', verdict.keep));
            continue;
          }
          const idle = use
            ? use.open
              ? `no chat ran in it for ${days} days`
              : 'its chats are archived or deleted'
            : 'no chat knows it';
          const why = verdict.go || idle;
          if (dry) {
            out.push(item(wt, 'cleaned', why));
            continue;
          }
          const bytes = walk.size(wt);
          const failed = yield* remove(git, wt, name(wt), verdict.save);
          out.push(failed ? item(wt, 'failed', failed) : item(wt, 'cleaned', why, bytes));
        }
        return out;
      });

    // The watcher's last measure says the host agent is past its cap.
    const overItsCap = (): boolean => {
      const budget = measuredBudget(host.store);
      return budget !== undefined && overCap(budget).some((p) => p.key === 'host-agent');
    };

    // What GitHub says of the branch's PR, with the agent's own gh login (its home holds it); when gh can't say, git does:
    // a HEAD that main holds is merged, and a branch whose remote branch is deleted (git's `[gone]`) is closed.
    const prsOf =
      (git: Git, home: string): Prs =>
      (wt, branch) =>
        Effect.gen(function* asking() {
          const listed = yield* Effect.promise(() =>
            host.run(
              ['gh', 'pr', 'list', '--head', branch, '--state', 'all', '--json', 'state,headRefOid', '--limit', '20'],
              { cwd: wt, env: { HOME: home, GH_PROMPT_DISABLED: '1' }, timeoutMs: 30_000 },
            ),
          );
          if (listed.code === 0) return prLook(listed.out);
          const inMain = yield* Effect.promise(() =>
            git(['-C', wt, 'merge-base', '--is-ancestor', 'HEAD', 'origin/main']),
          );
          if (inMain.code === 0) return { state: 'merged', head: '', inMain: true } as const;
          const track = yield* Effect.promise(() =>
            git(['-C', wt, 'for-each-ref', '--format=%(upstream:track)', `refs/heads/${branch}`]),
          );
          return { state: track.out.includes('[gone]') ? 'closed' : 'unknown', head: '' } as const;
        });

    return {
      pruneTrees,
      tidy: (dry, now = Date.now()) =>
        Effect.gen(function* tidying() {
          const ha = host.cluster().host_agent;
          if (!ha?.folder) return [];
          const home = join(ha.folder, 'home');
          const git: Git = (args) => host.run(['git', ...args]);
          const uses = yield* Effect.promise(() =>
            askAccounts(host, ha.id, null, runtime.worktrees, {}).then(
              (r) => (r.known ? new Map(Object.entries(r.trees).map(([path, use]) => [path, inMs(use)])) : undefined),
              () => undefined,
            ),
          );
          const items = yield* pruneTrees(git, home, ha.id, uses, dry, now, undefined, prsOf(git, home));
          return [...items, ...(yield* caches.trim(ha.folder, 'home', ha.id, dry, overItsCap(), now))];
        }),
    };
  }

  static readonly layer: Layer.Layer<
    CleanupHostagentService,
    never,
    HostContext | CleanupCachesService | CleanupWalkService
  > = Layer.effect(
    CleanupHostagentService,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      const caches = yield* CleanupCachesService;
      const walk = yield* CleanupWalkService;
      return CleanupHostagentService.of(CleanupHostagentService.make(host, caches, walk));
    }),
  );
}
