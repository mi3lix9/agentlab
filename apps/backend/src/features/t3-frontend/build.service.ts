// The host's side of the T3 frontend: which build is wanted (the T3 version the agents run, or the cluster's pin, with the
// release's overlay), the record of builds the hub's card reads, and the build itself: run by the host queue's job in a
// process of its own, kept apart from the one being served until it is whole, then switched to atomically.
import { BuildState, NO_BUILDS, type BuildKey, type T3Frontend } from '@agentlab/core/t3-frontend';
import { t3FrontendAccess } from '@agentlab/platform/cluster';
import { replaceLinkEffect, writeJsonAtomicEffect } from '@agentlab/platform/files';
import { mkdir, rename, rm } from '@agentlab/platform/files/fs';
import { Context, Effect, Layer } from 'effect';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { failing, whyOf, type CheckFailed } from '@/core/errors.ts';
import { agentsOf, HostContext, type Host, type JobRef } from '@/core/host-context.ts';
import { CURRENT_RELEASE, RELEASE } from '@/core/utils/host-settings.ts';
import { BuildFailed, OverlayMissing } from './errors.ts';
import {
  buildsOf,
  cacheOf,
  currentOf,
  due,
  folderOf,
  idOf,
  keyFolderOf,
  KEY_FILE,
  NOT_IN_RELEASE,
  STATE_FILE,
  summary,
  tagOf,
  versionFor,
} from './utils/build.ts';
import { identityOf } from './utils/protocol.ts';

// a build running longer than this has lost its process: the next one may start
export const STALE_MS = 3 * 3600_000;
const BUILD_MS = 2 * 3600_000;
const OVERLAY = ['apps', 't3-frontend', 'build.ts'];

export interface BuildOptions {
  readonly release?: string; // the release folder whose overlay is built (this one)
  readonly currentLink?: string; // agentctl's `current` link, whose folder's name is the release's
}

export interface Build {
  readonly wanted: Effect.Effect<BuildKey>;
  readonly status: Effect.Effect<T3Frontend>;
  // the watcher's look: a build is asked for when the wanted one is not the one served or failed
  readonly check: Effect.Effect<void, CheckFailed>;
  // a person's rebuild now
  readonly rebuild: Effect.Effect<JobRef, CheckFailed>;
  // the build itself (the process the job starts): the key and folder it made
  readonly build: (step: (text: string) => void) => Effect.Effect<BuildKey, BuildFailed | OverlayMissing>;
}

export class T3FrontendBuildService extends Context.Service<T3FrontendBuildService, Build>()(
  'agentlab/t3-frontend/T3FrontendBuildService',
) {
  static make(host: Host, options: BuildOptions = {}): Build {
    const release = options.release ?? RELEASE;
    const data = host.paths.data;
    const statePath = join(folderOf(data), STATE_FILE);
    const served = (): boolean => t3FrontendAccess(host.cluster()).route !== 'off';

    const readState = Effect.sync((): BuildState => {
      try {
        const parsed = BuildState.safeParse(JSON.parse(readFileSync(statePath, 'utf8')));
        return parsed.success ? parsed.data : NO_BUILDS;
      } catch {
        return NO_BUILDS; // no record yet, or one that is not ours
      }
    });
    const writeState = (state: BuildState): Effect.Effect<void, BuildFailed> =>
      Effect.suspend(() => mkdir(folderOf(data), { recursive: true })).pipe(
        Effect.andThen(writeJsonAtomicEffect(statePath, state)),
        Effect.mapError((error) => new BuildFailed({ why: `the build record: ${whyOf(error)}` })),
      );

    // The deployed release, whose overlay is built: a long-running host process started from an older one (a deploy that
    // changed no container restarts none) would otherwise build that one's patches under the current one's name.
    const releaseDir = (): string => {
      try {
        return realpathSync(options.currentLink ?? CURRENT_RELEASE);
      } catch {
        return release; // not run from a deployed release
      }
    };
    const releaseName = (): string => basename(releaseDir());
    // what T3 says it is, in an agent's userdata (server-runtime.json)
    const t3Of = (home: string): string => {
      try {
        const runtime = JSON.parse(readFileSync(join(home, '.t3', 'userdata', 'server-runtime.json'), 'utf8')) as {
          serverVersion?: unknown;
        };
        return typeof runtime.serverVersion === 'string' ? runtime.serverVersion : '';
      } catch {
        return '';
      }
    };

    const wanted = Effect.sync((): BuildKey => {
      const cfg = host.cluster();
      const reported = agentsOf(host).map((a) => t3Of(join(a.path, 'home')));
      const own = cfg.host_agent?.folder ? [t3Of(join(cfg.host_agent.folder, 'home'))] : [];
      return {
        t3: versionFor(cfg.hub.t3_frontend_version, reported.some(Boolean) ? reported : own),
        release: releaseName(),
      };
    });

    const fingerprint = Effect.sync((): string => {
      try {
        return identityOf(readFileSync(join(keyFolderOf(data), KEY_FILE), 'utf8')).fingerprint;
      } catch {
        return ''; // the server has not made its key yet
      }
    });

    const status = Effect.gen(function* summarizing() {
      return summary(yield* readState, yield* wanted, served(), t3FrontendAccess(host.cluster()), yield* fingerprint);
    });

    const check = Effect.gen(function* checking() {
      if (!served()) return;
      const key = yield* wanted;
      if (!key.t3) return; // no agent has said its T3 version yet
      if (due(yield* readState, key, Date.now(), STALE_MS) !== 'build') return;
      yield* Effect.tryPromise({ try: () => host.enqueue.t3Frontend('scheduled'), catch: failing('t3 frontend') });
    });

    const rebuild = Effect.tryPromise({
      try: () => host.enqueue.t3Frontend('from the hub'),
      catch: failing('t3 frontend'),
    });

    // the folders a switch leaves: the new build, the one it replaced and nothing else (a failed build's leftovers go)
    const prune = (keep: readonly string[]): Effect.Effect<void> =>
      Effect.sync(() => {
        const builds = buildsOf(data);
        for (const name of existsSync(builds) ? readdirSync(builds) : []) {
          if (!keep.includes(name)) rmSync(join(builds, name), { recursive: true, force: true });
        }
      });

    // the build script's cache holds gigabytes: only the work folder of this tag and the outputs of this tag stay
    const pruneCache = (tag: string): Effect.Effect<void> =>
      Effect.sync(() => {
        const keepIn: Record<string, (name: string) => boolean> = {
          work: (name) => name === tag,
          builds: (name) => name.startsWith(`${tag}-`),
        };
        for (const [folder, keeps] of Object.entries(keepIn)) {
          const at = join(cacheOf(data), folder);
          for (const name of existsSync(at) ? readdirSync(at) : []) {
            if (!keeps(name)) rmSync(join(at, name), { recursive: true, force: true });
          }
        }
      });

    // `current` made to name the build, in one rename
    const switchTo = (id: string): Effect.Effect<void, BuildFailed> =>
      replaceLinkEffect(join('builds', id), currentOf(data)).pipe(
        Effect.mapError((error) => new BuildFailed({ why: `switching to the new build: ${whyOf(error)}` })),
      );

    const build = (step: (text: string) => void): Effect.Effect<BuildKey, BuildFailed | OverlayMissing> =>
      Effect.gen(function* building() {
        if (!served()) return yield* new BuildFailed({ why: 'this cluster does not serve the T3 frontend' });
        const key = yield* wanted;
        const before = yield* readState;
        const fail = (why: string): Effect.Effect<never, BuildFailed> =>
          writeState({ ...before, building: null, failed: { ...key, at: Date.now(), why } }).pipe(
            Effect.andThen(Effect.fail(new BuildFailed({ why }))),
          );
        const from = releaseDir();
        const script = join(from, ...OVERLAY);
        if (!existsSync(script)) {
          yield* writeState({ ...before, building: null, failed: { ...key, at: Date.now(), why: NOT_IN_RELEASE } });
          return yield* new OverlayMissing();
        }
        if (!key.t3) return yield* new BuildFailed({ why: 'no agent has reported its T3 version yet' });
        const id = idOf(key);
        const partial = join(buildsOf(data), `${id}.partial`);
        yield* writeState({ ...before, building: { ...key, since: Date.now() } });
        step(`Building the T3 frontend for T3 ${key.t3}…`);
        const ran = yield* Effect.tryPromise({
          try: async () => {
            rmSync(partial, { recursive: true, force: true });
            mkdirSync(partial, { recursive: true });
            const args = [script, '--tag', tagOf(key.t3), '--out', partial, '--cache', cacheOf(data)];
            return host.run([process.execPath, ...args], {
              timeoutMs: BUILD_MS,
              cwd: from,
              onLine: (line) => {
                step(line.slice(0, 200));
              },
            });
          },
          catch: (error) => new BuildFailed({ why: whyOf(error) }),
        }).pipe(Effect.catch((e) => fail(e.why)));
        const last = ran.out.split('\n').findLast((line) => line.trim()) ?? '';
        if (ran.code !== 0) return yield* fail(last.slice(-300) || `the build exited ${ran.code}`);
        if (!existsSync(join(partial, 'index.html'))) return yield* fail('the build wrote no index.html');
        step('Switching to the new build…');
        const final = join(buildsOf(data), id);
        yield* rm(final, { recursive: true, force: true }).pipe(
          Effect.andThen(rename(partial, final)),
          Effect.mapError((error) => new BuildFailed({ why: `keeping the build: ${whyOf(error)}` })),
          Effect.andThen(switchTo(id)),
          Effect.catch((e) => fail(e.why)),
        );
        const earlier = before.good?.id;
        yield* writeState({ good: { ...key, id, at: Date.now() }, building: null, failed: null });
        yield* prune([id, ...(earlier ? [earlier] : [])]);
        yield* pruneCache(tagOf(key.t3));
        return key;
      });

    return { wanted, status, check, rebuild, build };
  }

  static readonly layer: Layer.Layer<T3FrontendBuildService, never, HostContext> = Layer.effect(
    this,
    Effect.map(Effect.service(HostContext), (host) => this.make(host)),
  );
}
