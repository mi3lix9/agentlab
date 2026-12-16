// What the host agent looks like on the machine: its unit and cgroup, its Accounts app, its code index and the containers'
// mounts, and the files it keeps. Each question is one Effect; `host` is the part a test or a caller may replace.
import { Context, Effect, Layer } from 'effect';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, resolve as resolvePath } from 'node:path';
import type { Cluster, HostAgentProject } from '@/core/config.ts';
import { Util, type Failed, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import { RELEASE } from '@/features/setup/index.ts';
import { pins as pinned, StacksPinsService, type StacksPins } from '@/features/stacks/index.ts';
import { HostAgentAccountsService, type HostAgentAccounts } from './accounts.service.ts';
import {
  CODE_INDEX_SCRIPT,
  codeIndexCacheProblem,
  folder,
  inUnitCgroup,
  LIVE_PATHS,
  supervisorConf,
  UNIT,
  type HostPaths,
  type LiveProject,
} from './utils/hostagent.ts';

type Failure = Failed | TimeoutExpired;

const foreignOwner = (dir: string, uid = 0): Effect.Effect<{ path: string; uid: number } | null> =>
  Effect.sync(() => {
    for (let p = resolvePath(dir); ; p = dirname(p)) {
      try {
        const owner = statSync(p).uid;
        if (owner !== 0 && owner !== uid) return { path: p, uid: owner };
      } catch {
        // not there yet: codebase-memory-mcp creates it
      }
      if (p === dirname(p)) return null;
    }
  });

// What it asks the machine
export interface HostAgentHost {
  // the files it is made of, and the code index's cache (a setup into a throwaway root writes them elsewhere)
  readonly paths: Effect.Effect<HostPaths>;
  readonly active: Effect.Effect<boolean, Failure>;
  // the cgroup its running processes are in ('' when stopped), e.g. /agentlab.slice/agentlab-host-agent.service
  readonly cgroup: Effect.Effect<string, Failure>;
  // whether this process runs in the host agent's unit (its T3 terminal, its Claude Code)
  readonly insideUnit: Effect.Effect<boolean>;
  // whether its Accounts process started before the release it runs from was switched (a deploy since)
  readonly accountsStale: (cfg: Cluster) => Effect.Effect<boolean, Failure>;
  // the projects in its T3, [] while its Accounts app can't say
  readonly projects: (cfg: Cluster) => Effect.Effect<LiveProject[]>;
  // whether its Accounts app answers: false until the unit has started it and T3 has a database
  readonly answers: (cfg: Cluster) => Effect.Effect<boolean>;
  // host/hostagent/codebase-memory.sh into `dir`; '' or why it failed
  readonly installCodeIndex: (cfg: Cluster, dir: string) => Effect.Effect<string, Failure>;
  // what `bin --version` prints, or null when it is missing or does not run
  readonly codeIndexVersion: (bin: string) => Effect.Effect<string | null>;
  // why `bin` can't keep its settings in its cache, or '': run with the environment its Accounts app gives it (`env`,
  // its HOME and CBM_CACHE_DIR), as a check outside it has no HOME (reading one creates the cache when it is missing)
  readonly codeIndexCacheRefused: (bin: string, env: Record<string, string>) => Effect.Effect<string>;
  // every container's writable bind mounts (none when Docker doesn't answer)
  readonly dockerMounts: Effect.Effect<string[], Failure>;
  // a T3 project of the host agent's own, through its Accounts app
  readonly addProject: (cfg: Cluster, project: HostAgentProject) => Effect.Effect<void, Failed>;
}

export interface HostAgentProbe {
  readonly host: HostAgentHost;
  // The first folder from `dir` up that neither root nor `uid` owns, with its owner; null when every one is fine.
  readonly foreignOwner: (dir: string, uid?: number) => Effect.Effect<{ path: string; uid: number } | null>;
  readonly realpath: (path: string) => Effect.Effect<string>;
  // whether there is something at `path`, a link that points nowhere too
  readonly lexists: (path: string) => Effect.Effect<boolean>;
  readonly modeOf: (path: string) => Effect.Effect<number | undefined>;
  readonly ownedByRoot: (path: string) => Effect.Effect<boolean>;
}

const liveHost = (util: UtilApi, accounts: HostAgentAccounts, pins: StacksPins): HostAgentHost => ({
  paths: Effect.succeed(LIVE_PATHS),
  active: Effect.map(util.run(['systemctl', 'is-active', '-q', UNIT], { check: false }), ([rc]) => rc === 0),
  cgroup: Effect.gen(function* grouping() {
    const [rc, out] = yield* util.run(['systemctl', 'show', '-p', 'ControlGroup', '--value', UNIT], { check: false });
    return rc ? '' : out.trim();
  }),
  insideUnit: Effect.map(util.readText('/proc/self/cgroup'), (text) => inUnitCgroup(text ?? '')),
  accountsStale: (cfg) =>
    Effect.gen(function* checking() {
      const [rc, out] = yield* util.run(['supervisorctl', '-c', supervisorConf(cfg), 'pid', 'accounts'], {
        check: false,
      });
      const pid = Number(out.trim());
      if (rc || !Number.isInteger(pid) || pid <= 0) return false;
      return yield* Effect.sync(() => {
        try {
          return statSync(`/proc/${pid}`).ctimeMs < lstatSync(RELEASE).mtimeMs;
        } catch {
          return false;
        }
      });
    }),
  projects: (cfg) => accounts.projects(cfg),
  answers: (cfg) => accounts.answers(cfg),
  installCodeIndex: (cfg, dir) =>
    Effect.gen(function* installing() {
      const { CBM_VERSION, CBM_SHA256 } = pinned.buildArgs(yield* pins.builds(cfg));
      const env = { ...process.env, CBM_VERSION, CBM_SHA256 };
      const [rc, out] = yield* util.run(['bash', CODE_INDEX_SCRIPT, dir], { check: false, env, cwd: folder(cfg) });
      return rc ? `exit ${rc}: ${out.trim().slice(-300)}` : '';
    }),
  codeIndexVersion: (bin) =>
    Effect.gen(function* versioning() {
      if (!(yield* util.exists(bin))) return null;
      const [rc, out] = yield* util.run([bin, '--version'], { check: false, timeout: 60 });
      return rc ? null : out.trim();
    }).pipe(Effect.catch(() => Effect.succeed(null))), // timed out
  codeIndexCacheRefused: (bin, env) =>
    Effect.gen(function* refusing() {
      if (!(yield* util.exists(bin))) return '';
      const cache = env['CBM_CACHE_DIR'] ?? '';
      // as whoever owns the cache: the host agent's user when it runs rootless
      const owner = yield* Effect.sync(() => {
        try {
          return statSync(cache);
        } catch {
          return null;
        }
      });
      const uid = owner?.uid ?? 0;
      const as = uid ? ['setpriv', `--reuid=${uid}`, `--regid=${owner?.gid ?? uid}`, '--init-groups'] : [];
      const [rc, out] = yield* util.run([...as, bin, 'config', 'get', 'auto_index'], {
        check: false,
        timeout: 60,
        env: { ...process.env, ...env },
      });
      return rc ? codeIndexCacheProblem(cache, out, yield* foreignOwner(cache, uid)) : '';
    }).pipe(Effect.catch(() => Effect.succeed(''))), // timed out: the version check says so
  dockerMounts: Effect.gen(function* mounting() {
    const [rc, ids] = yield* util.run(['docker', 'ps', '-aq'], { check: false });
    if (rc || !ids.trim()) return [];
    const format = '{{range .Mounts}}{{if and .RW (eq .Type "bind")}}{{println .Source}}{{end}}{{end}}';
    const [code, out] = yield* util.run(
      ['docker', 'inspect', '--format', format, ...ids.split(/\s+/).filter(Boolean)],
      { check: false },
    );
    return code ? [] : out.split('\n').filter((l) => l.startsWith('/'));
  }),
  addProject: (cfg, project) => accounts.addProject(cfg, project),
});

export class HostAgentProbeService extends Context.Service<HostAgentProbeService, HostAgentProbe>()(
  'agentlab/host-agent/HostAgentProbeService',
) {
  static host = liveHost;

  static make(
    util: UtilApi,
    accounts: HostAgentAccounts,
    pins: StacksPins,
    host: HostAgentHost = HostAgentProbeService.host(util, accounts, pins),
  ): HostAgentProbe {
    return {
      host,
      foreignOwner,
      realpath: (path) =>
        Effect.sync(() => {
          try {
            return realpathSync(path);
          } catch {
            return path;
          }
        }),
      lexists: (path) =>
        Effect.sync(() => {
          try {
            lstatSync(path);
            return true;
          } catch {
            return false;
          }
        }),
      modeOf: (path) =>
        Effect.sync(() => {
          try {
            return statSync(path).mode & 0o7777;
          } catch {
            return undefined;
          }
        }),
      ownedByRoot: (path) =>
        Effect.sync(() => {
          try {
            return statSync(path).uid === 0;
          } catch {
            return true;
          }
        }),
    };
  }

  static layer: Layer.Layer<HostAgentProbeService, never, Util | HostAgentAccountsService | StacksPinsService> =
    Layer.effect(
      HostAgentProbeService,
      Effect.gen(function* made() {
        return HostAgentProbeService.of(
          HostAgentProbeService.make(yield* Util, yield* HostAgentAccountsService, yield* StacksPinsService),
        );
      }),
    );
}
